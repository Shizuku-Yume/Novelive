import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
	type Character,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import {
	compileEditorScript,
	parseScript,
	withExtraSpeakers,
} from '@novelive/format/script'
import type {
	ChapterChangedEvent,
	CommandInput,
	CommandOutput,
} from '../../contract'
import {
	plannedAssetName,
	resolveInheritedAssetRegistry,
	withStature,
} from '../../domain/assets'
import {
	chapterResourceLockKey,
	contentRevision,
	ProjectStore,
	withResourceLock,
	writeAuditedFile,
} from '../../domain/project'
import {
	commitSceneEdits,
	discardAcceptedMarks,
	discardMark,
	editChapterScripts,
	pendingMarks,
	syncMarkProposalAfterResolve,
} from '../../domain/script'
import {
	chapterCitation,
	hasSource,
	paragraphCitation,
} from '../../domain/source'
import { existing, isFsError } from '../../fs-error'
import type { Project } from '../../project'
import { settingsRevision } from '../rules'

type Snapshot = CommandOutput<'editor.editLine'>

export class ProjectEditor {
	private readonly editors = new Map<string, string>()

	constructor(
		private readonly project: Project,
		readonly volumeId: string,
		private readonly workId: string,
		private readonly notify?: (
			chapterId: string,
			revision: string,
			reason: ChapterChangedEvent['payload']['reason'],
		) => void,
	) {}

	open(
		input: CommandInput<'editor.open'>,
	): Promise<CommandOutput<'editor.open'>> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				const editorId = randomUUID()

				this.editors.set(editorId, input.chapterId)
				return {
					editorId,
					chapter: model.snapshot,
					registry: { formatVersion, entries: model.options.assets },
					speakerNames: model.speakerNames,
					settings: model.settings,
					settingsRevision: settingsRevision(
						this.project,
						this.workId,
						model.settings,
					),
				}
			},
		)
	}

	close(
		input: CommandInput<'editor.close'>,
	): Promise<CommandOutput<'editor.close'>> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => ({
				closed:
					input.workId === this.workId &&
					this.editors.get(input.editorId) === input.chapterId &&
					this.editors.delete(input.editorId),
			}),
		)
	}

	snapshot(input: CommandInput<'editor.open'>): Promise<Snapshot> {
		return this.snapshotDetails(input).then(({ chapter }) => chapter)
	}

	async snapshotDetails(input: CommandInput<'editor.open'>): Promise<{
		chapter: Snapshot
		settings: CommandOutput<'editor.open'>['settings']
		settingsRevision: string
	}> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				return {
					chapter: model.snapshot,
					settings: model.settings,
					settingsRevision: settingsRevision(
						this.project,
						this.workId,
						model.settings,
					),
				}
			},
		)
	}

	resolveMark(input: CommandInput<'editor.resolveMark'>): Promise<Snapshot> {
		return withResourceLock(
			this.project,
			// The chapter snapshot is checked against expectedRevision and the
			// work file gains a custom mark: both resources stay stable for the
			// duration, ordered inside withResourceLock.
			[
				`settings:${input.workId}`,
				chapterResourceLockKey(input.workId, input.chapterId),
			],
			async () => {
				this.openEditor(input)
				const model = await this.loadChapter(input.chapterId)
				this.checkRevision(model.snapshot, input.expectedRevision)
				const { project, workId, volumeId } = this
				const mark = model.snapshot.markSuggestions.find(
					({ id }) => id === input.suggestionId,
				)
				if (!mark) throw { code: 'not_found', message: '找不到这个标记提议。' }
				const { name, css, perChar } = mark
				const db = project.database
				const accept = input.decision === 'accept'
				// No transaction of its own: writeAuditedFile commits this together
				// with the write-intent row in one atomic unit; the discard path runs
				// alone and is itself a single-statement-critical sequence.
				const record = () => {
					let nextWorkRevision: number | undefined
					if (accept) {
						discardAcceptedMarks(project, workId, name)
						new ProjectStore(db).sessions.recordChange({
							workId,
							role: 'writer',
							anchorKind: 'chapter',
							anchorId: input.chapterId,
							title: '接受标注',
							summary: name,
							change: {
								kind: 'text',
								before: '待确认',
								after: `已接受：${name}`,
							},
						})
						db.prepare(
							'UPDATE work SET revision = revision + 1, updated_at = ? WHERE work_id = ?',
						).run(Date.now(), workId)
						nextWorkRevision = Number(
							db
								.prepare('SELECT revision FROM work WHERE work_id = ?')
								.get(workId)?.revision ?? 0,
						)
					} else discardMark(project, workId, mark.id)
					syncMarkProposalAfterResolve(db, workId, {
						suggestionId: mark.id,
						name,
						accepted: accept,
						nextWorkRevision,
					})
				}
				if (accept) {
					if (Object.hasOwn(model.settings.customMarks, name))
						throw {
							code: 'stale_revision',
							message: '这个标记已存在，请刷新后重试。',
						}
					const file = projectFiles.work(volumeId, workId)
					const work = await project.read(file)
					const settings = {
						...work.settings,
						customMarks: {
							...work.settings.customMarks,
							[name]: { css, perChar },
						},
					}
					await writeAuditedFile(
						project,
						file.path,
						`${JSON.stringify({ ...work, settings }, null, '\t')}\n`,
						record,
					)
				} else record()
				const { snapshot } = await this.loadChapter(input.chapterId)
				return snapshot
			},
		)
	}

	/** Runs `run` under the edit lock only while the chapter still has `expectedRevision`. */
	whileCurrent<T>(
		input: { workId: string; chapterId: string; expectedRevision: string },
		run: () => Promise<T>,
	): Promise<T> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				this.checkRevision(model.snapshot, input.expectedRevision)
				return run()
			},
		)
	}

	/** The chapter snapshot with one scene compiled against the project's assets. */
	compiledScene(input: CommandInput<'editor.open'>, sceneId: string) {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				const index = model.scripts.findIndex((s) => s.sceneId === sceneId)
				if (index < 0) throw { code: 'not_found', message: '找不到场景。' }
				const compiled = compileEditorScript(model.scripts, model.options)
				return {
					snapshot: model.snapshot,
					scene: model.snapshot.scenes[index],
					compiled: compiled[index].scene,
				}
			},
		)
	}

	editLine(input: CommandInput<'editor.editLine'>): Promise<Snapshot> {
		return this.editLines({
			...input,
			edits: [{ sceneId: input.sceneId, edit: input.edit }],
		})
	}

	editLines(input: CommandInput<'editor.editLines'>): Promise<Snapshot> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.openEditor(input)
				const model = await this.loadChapter(input.chapterId)

				const scripts = editChapterScripts(
					model.scripts,
					model.options,
					input,
					model.snapshot.revision,
				)
				if (scripts === model.scripts) return model.snapshot
				const { chapterId } = input
				await commitSceneEdits(
					this.project,
					this.chapterRef(chapterId),
					model.chapter,
					model.seq,
					model.scripts,
					scripts,
					'edit',
				)
				const { snapshot } = await this.loadChapter(chapterId)
				this.notify?.(input.chapterId, snapshot.revision, 'edit')
				return snapshot
			},
		)
	}

	replaceScene(
		input: CommandInput<'editor.rewriteScene'>,
		change: (nvs: string) => string,
	): Promise<Snapshot> {
		return withResourceLock(
			this.project,
			chapterResourceLockKey(input.workId, input.chapterId),
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				this.checkRevision(model.snapshot, input.expectedRevision)
				const scene = model.scripts.find(
					({ sceneId }) => sceneId === input.sceneId,
				)
				if (!scene) throw { code: 'not_found', message: '找不到场景。' }
				const nvs = change(scene.nvs)

				if (nvs === scene.nvs) return model.snapshot
				const scripts = model.scripts.map((item) =>
					item === scene ? { ...scene, nvs } : item,
				)
				compileEditorScript(scripts, model.options)
				const { chapterId } = input
				await commitSceneEdits(
					this.project,
					this.chapterRef(chapterId),
					model.chapter,
					model.seq,
					model.scripts,
					scripts,
					'rewrite',
				)
				const { snapshot } = await this.loadChapter(chapterId)
				this.notify?.(chapterId, snapshot.revision, 'rewrite')
				return snapshot
			},
		)
	}

	private checkWork(workId: string) {
		if (workId !== this.workId)
			throw { code: 'not_found', message: '工程中找不到这部作品。' }
	}

	private checkRevision(snapshot: Snapshot, expectedRevision: string) {
		if (snapshot.revision !== expectedRevision)
			throw { code: 'stale_revision', message: '章节已改变，请刷新后重试。' }
	}

	private openEditor(input: CommandInput<'editor.close'>) {
		this.checkWork(input.workId)
		const editor = this.editors.get(input.editorId)
		if (editor !== input.chapterId)
			throw { code: 'not_found', message: '编辑器已关闭。' }
	}
	private chapterRef(chapterId: string) {
		return { volumeId: this.volumeId, workId: this.workId, chapterId }
	}

	private revision(
		chapter: unknown,
		{
			paragraphs,
			scenes,
			markSuggestions,
		}: Pick<Snapshot, 'paragraphs' | 'scenes' | 'markSuggestions'>,
	) {
		return contentRevision([
			this.workId,
			chapter,
			paragraphs,
			scenes,
			markSuggestions,
		])
	}

	private async loadChapter(chapterId: string) {
		const { project, volumeId, workId } = this
		const work = await project.read(projectFiles.work(volumeId, workId))
		if (!work.chapterIds.includes(chapterId))
			throw { code: 'not_found', message: '作品中找不到这一章。' }
		const ref = this.chapterRef(chapterId)
		const readSource = () =>
			project.readFile(projectFiles.chapterText(chapterId))
		const [chapter, body, { assets, characterNames }] = await Promise.all([
			project.read(projectFiles.chapter(ref)),
			work.derivedFrom ? existing(readSource) : readSource(),
			this.resources(),
		])
		const source = body
			?.toString('utf8')
			.trimEnd()
			.split(/\r?\n\r?\n/)
		const indexed = hasSource(project.database, workId)
		const paragraphs = chapter.paragraphIds.map((id, index) => ({
			id,
			text: source ? source[index] : '',
			...(indexed
				? {
						citation: paragraphCitation(
							project.database,
							workId,
							chapterId,
							id,
						),
					}
				: {}),
		}))
		const scripts = await Promise.all(
			chapter.sceneIds.map(async (sceneId) => ({
				sceneId,
				nvs: await project.readFile(projectFiles.scene(ref, sceneId)).then(
					(bytes) => bytes.toString('utf8'),
					(error: unknown) => {
						// A chapter the production pipeline never wrote (unpublished or
						// still producing) has no scene files on disk: that absence is
						// the expected `unpublished` empty state, not a broken project.
						if (isFsError(error, 'ENOENT'))
							throw {
								code: 'unpublished',
								message: '本章尚未制作完成',
							}
						throw error
					},
				),
			})),
		)
		const customMarks = Object.keys(work.settings.customMarks)
		const speakerNames = withExtraSpeakers(
			characterNames,
			scripts.flatMap((s) => parseScript(s.nvs, { customMarks }).scenes),
			(id) => plannedAssetName(project, workId, id),
		)
		const options = {
			assets,
			speakers: Object.keys(speakerNames),
			customMarks,
			paragraphIds: chapter.paragraphIds,
		}
		const compiled = scripts.length ? compileEditorScript(scripts, options) : []
		const scenes = scripts.map((script, index) => {
			const { from, to } = compiled[index].scene.source
			const sourceIds = chapter.paragraphIds.slice(
				chapter.paragraphIds.indexOf(from),
				chapter.paragraphIds.indexOf(to) + 1,
			)
			return {
				...script,
				sourceIds,
				...(indexed
					? {
							citation: chapterCitation(
								project.database,
								workId,
								chapterId,
								sourceIds,
							),
						}
					: {}),
			}
		})
		const content = {
			workId,
			chapterId,
			title: chapter.title,
			paragraphs,
			scenes,
			markSuggestions: pendingMarks(project, { workId, chapterId }),
		}
		const snapshot: Snapshot = {
			...content,
			revision: this.revision(chapter, content),
		}
		return {
			seq: work.chapterIds.indexOf(chapterId) + 1,
			chapter,
			scripts,
			snapshot,
			options,
			speakerNames,
			settings: work.settings,
		}
	}

	private async resources() {
		const { project, volumeId, workId } = this
		const { registry } = await resolveInheritedAssetRegistry(project, {
			level: 'work',
			volumeId,
			workId,
		})
		const names = new Map<string, string>()
		const characters: Character[] = []
		for (const scope of [
			{ level: 'series' },
			{ level: 'volume', volumeId },
			{ level: 'work', volumeId, workId },
		] as const) {
			const path = dirname(projectFiles.character(scope, 'character').path)
			const files = await existing(() =>
				readdir(join(project.root, path), { withFileTypes: true }),
			)
			for (const file of files ?? []) {
				if (!file.isFile() || !/^[a-z0-9][a-z0-9_-]*\.json$/.test(file.name))
					continue
				const { entries } = await project.read(
					projectFiles.character(scope, file.name.slice(0, -5)),
				)
				for (const entry of entries) {
					names.set(entry.id, entry.name)
					characters.push(entry)
				}
			}
		}
		return {
			assets: withStature(registry.entries, characters),
			characterNames: Object.fromEntries(names),
		}
	}
}
