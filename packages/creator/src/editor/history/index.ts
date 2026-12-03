import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
	type AssetRegistry,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import {
	applyScriptLinePatch,
	compileEditorScript,
	editScriptLine,
	ScriptEditError,
	type ScriptLinePatch,
} from '../../../../format/src/script/editing'
import type {
	ChapterChangedEvent,
	CommandInput,
	CommandOutput,
} from '../../contract'
import { isFsError } from '../../fs-error'
import type { Project } from '../../project'
import { existing } from '../../synthesis/patch'
import { discardAcceptedMarks, discardMark, pendingMarks } from '../marks'
import { settingsRevision } from '../rules'
import {
	chapterHistoryHead,
	contentRevision,
	listHistory as listHistoryRows,
	recordHistory,
	withResourceLock,
	writeAuditedFile,
	writeAuditedFiles,
} from './storage'

export {
	drainResourceLocks,
	listHistory,
	recordHistory,
	withResourceLock,
} from './storage'

type Snapshot = CommandOutput<'editor.editLine'>
type LineEdit = CommandInput<'editor.editLine'>['edit']
type EditKind = LineEdit['kind']

type UndoStep = {
	sceneId: string
	lineId: string
	kind: EditKind
	previous: string
	next: string
	patch?: ScriptLinePatch
	inverseEdit?: LineEdit
}
/** Several edits saved together undo together, inverse order. */
type UndoGroup = UndoStep[]
type OpenEditor = { chapterId: string; revision: string; undo: UndoGroup[] }

/** History payload shapes for structural edits (JSON-encoded in the row). */
type StructuralPayload = {
	text?: string
	afterLineId: string | null
	block?: string[]
}

function structuralPayload(value: string | null): StructuralPayload | null {
	if (value === null) return null
	try {
		const parsed: unknown = JSON.parse(value)
		if (parsed && typeof parsed === 'object' && 'afterLineId' in parsed)
			return parsed as StructuralPayload
		return null
	} catch {
		return null
	}
}

export class ProjectEditor {
	private readonly editors = new Map<string, OpenEditor>()

	constructor(
		private readonly project: Project,
		private readonly volumeId: string,
		private readonly workId: string,
		/**
		 * Chapter-write notification: invoked with the new revision after every
		 * committed chapter mutation (edit, undo, rewrite application). The
		 * runtime wires it to the `chapter.changed` event so open surfaces
		 * reload instead of going stale.
		 */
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
			`chapter:${input.chapterId}`,
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				const editorId = randomUUID()
				const undo = this.reconstructUndo(input.chapterId, model)
				this.editors.set(editorId, {
					chapterId: input.chapterId,
					revision: model.snapshot.revision,
					undo,
				})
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
					undoLines: undo.map((group) =>
						group.map((step) => `${step.sceneId}:${step.lineId}`).join(','),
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
			`chapter:${input.chapterId}`,
			async () => ({
				closed:
					input.workId === this.workId &&
					this.editors.get(input.editorId)?.chapterId === input.chapterId &&
					this.editors.delete(input.editorId),
			}),
		)
	}

	snapshot(
		input: CommandInput<'editor.open'> & { editorId?: string },
	): Promise<Snapshot> {
		return this.snapshotDetails(input).then(({ chapter }) => chapter)
	}

	/** Chapter snapshot plus settings, syncing an open session's revision. */
	async snapshotDetails(
		input: CommandInput<'editor.open'> & { editorId?: string },
	): Promise<{
		chapter: Snapshot
		settings: CommandOutput<'editor.open'>['settings']
		settingsRevision: string
		undoLines: string[]
	}> {
		return withResourceLock(
			this.project,
			`chapter:${input.chapterId}`,
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				const editor = input.editorId
					? this.editors.get(input.editorId)
					: undefined
				if (editor && editor.chapterId === input.chapterId)
					// Syncing keeps undo valid across revision bumps that left scenes
					// untouched (e.g. mark resolution); a stale step still fails
					// `stale_revision` in `applyScriptLinePatch` rather than corrupting.
					editor.revision = model.snapshot.revision
				return {
					chapter: model.snapshot,
					settings: model.settings,
					settingsRevision: settingsRevision(
						this.project,
						this.workId,
						model.settings,
					),
					undoLines:
						editor?.chapterId === input.chapterId
							? editor.undo.map((group) =>
									group
										.map((step) => `${step.sceneId}:${step.lineId}`)
										.join(','),
								)
							: [],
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
			[`settings:${input.workId}`, `chapter:${input.chapterId}`],
			async () => {
				const editor = this.openEditor(input)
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
					if (accept) {
						discardAcceptedMarks(project, workId, name)
						db.prepare(
							'UPDATE work SET settings_rev = settings_rev + 1 WHERE work_id = ?',
						).run(workId)
					} else discardMark(project, workId, mark.id)
					return recordHistory(project, workId, {
						kind: 'resolve-mark',
						origin: 'creator',
						chapterId: input.chapterId,
						previous: JSON.stringify(mark),
						next: accept ? JSON.stringify({ name, css, perChar }) : null,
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
				if (editor.revision === model.snapshot.revision)
					editor.revision = snapshot.revision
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
			`chapter:${input.chapterId}`,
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
			`chapter:${input.chapterId}`,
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
			`chapter:${input.chapterId}`,
			async () => {
				const editor = this.openEditor(input)
				const model = await this.loadChapter(input.chapterId)
				// Stale-revision rebase (ED-7): when the chapter moved externally
				// but every edit is a single-line text/expression replacement whose
				// target line is unchanged, the edits apply against the new
				// revision — positions resolve by line id, never by offset.
				// Structural edits (insert/delete/move) still conflict: their
				// anchors may have shifted meaning.
				const stale = model.snapshot.revision !== input.expectedRevision
				if (stale) {
					const rebaseable = input.edits.every(
						({ edit }) => edit.kind === 'text' || edit.kind === 'expression',
					)
					if (!rebaseable)
						this.checkRevision(model.snapshot, input.expectedRevision)
				}
				// Apply every edit in order against the accumulated in-memory
				// scenes. Nothing writes to disk until all edits compile, so the
				// batch is atomic by construction.
				type Applied = {
					sceneId: string
					edit: LineEdit
					result: ReturnType<typeof editScriptLine>
				}
				const applied: Applied[] = []
				let scripts = model.scripts
				for (const { sceneId, edit } of input.edits) {
					let result: ReturnType<typeof editScriptLine>
					try {
						result = editScriptLine(scripts, sceneId, edit, model.options)
					} catch (error) {
						if (
							stale &&
							error instanceof ScriptEditError &&
							error.code === 'stale_revision'
						)
							throw {
								code: 'stale_revision',
								message: '章节已改变，请刷新后重试。',
							}
						throw error
					}
					// 移动的 previous/next 内容相同（行本身没变，只是位置
					// 变了）；真正的移动两者都非空，位置没动的移动报空串——
					// 语义 noop，不落盘、不记历史。
					if (
						result.previous !== result.next ||
						(edit.kind === 'move' && result.previous !== '')
					) {
						applied.push({ sceneId, edit, result })
						scripts = scripts.map((item) =>
							item.sceneId === sceneId ? { ...item, nvs: result.nvs } : item,
						)
					}
				}
				if (!applied.length) return model.snapshot
				const snapshot = await this.writeBatch(
					model,
					applied.map(({ sceneId, edit, result }) => ({
						sceneId,
						edit,
						result,
					})),
					scripts,
					'creator',
				)
				this.notify?.(input.chapterId, snapshot.revision, 'edit')
				// The undo group inverts the batch: exact inverse patches in
				// reverse application order.
				const group: UndoGroup = applied
					.map(({ sceneId, edit, result }) =>
						this.inverseStep(sceneId, edit, result),
					)
					.reverse()
				editor.undo.push(group)
				editor.revision = snapshot.revision
				return snapshot
			},
		)
	}

	/** Exact in-session inverse of one just-applied edit. */
	private inverseStep(
		sceneId: string,
		edit: LineEdit,
		result: ReturnType<typeof editScriptLine>,
	): UndoStep {
		const inversePatch: ScriptLinePatch = {
			offset: result.patch.offset,
			before: result.patch.after,
			after: result.patch.before,
		}
		if (edit.kind === 'insert') {
			// Undoing an insert deletes the inserted line. The anchor rides
			// along in the display payload so a later redo can re-insert at
			// the same position with the original id (reinsertion contract).
			return {
				sceneId,
				lineId: result.lineId,
				kind: 'delete',
				previous: JSON.stringify({
					text: result.next,
					afterLineId: edit.afterLineId,
				} satisfies StructuralPayload),
				next: '',
				patch: inversePatch,
			}
		}
		if (edit.kind === 'delete') {
			// Undoing a delete re-inserts the removed line at its old anchor.
			return {
				sceneId,
				lineId: edit.lineId,
				kind: 'insert',
				previous: '',
				next: result.previous,
				patch: inversePatch,
			}
		}
		if (edit.kind === 'move') {
			return {
				sceneId,
				lineId: edit.lineId,
				kind: 'move',
				previous: JSON.stringify({
					afterLineId: result.afterAnchor,
					block: edit.block,
				} satisfies StructuralPayload),
				next: JSON.stringify({
					afterLineId: result.beforeAnchor,
					block: edit.block,
				} satisfies StructuralPayload),
				patch: inversePatch,
			}
		}
		return {
			sceneId,
			lineId: edit.lineId,
			kind: edit.kind,
			previous: result.next,
			next: result.previous,
			patch: inversePatch,
		}
	}

	undo(
		input: CommandInput<'editor.undo'>,
	): Promise<CommandOutput<'editor.undo'>> {
		return withResourceLock(
			this.project,
			`chapter:${input.chapterId}`,
			async () => {
				const editor = this.openEditor(input)
				const model = await this.loadChapter(input.chapterId)
				this.checkRevision(model.snapshot, input.expectedRevision)
				const group = editor.undo.at(-1)
				if (!group?.length)
					return {
						chapter: model.snapshot,
						undoLines: this.undoLines(editor),
						undone: [],
					}
				this.checkRevision(model.snapshot, editor.revision)
				// Apply every inverse in group order (already reverse of the
				// forward batch). In-session steps carry exact patches; steps
				// reconstructed from persisted history compute their inverse edit
				// lazily against the live text so positions never desync.
				type Reversal = {
					sceneId: string
					edit: LineEdit
					result: ReturnType<typeof editScriptLine>
					step: UndoStep
				}
				const reversals: Reversal[] = []
				let scripts = model.scripts
				for (const step of group) {
					const scene = scripts.find(({ sceneId }) => sceneId === step.sceneId)
					if (!scene) throw { code: 'not_found', message: '找不到场景。' }
					let nvs: string
					let result: ReturnType<typeof editScriptLine> | undefined
					if (step.inverseEdit) {
						result = editScriptLine(
							scripts,
							step.sceneId,
							step.inverseEdit,
							model.options,
						)
						nvs = result.nvs
					} else if (step.patch) {
						nvs = applyScriptLinePatch(scene.nvs, step.patch)
						compileEditorScript(
							scripts.map((item) =>
								item === scene ? { ...scene, nvs } : item,
							),
							model.options,
						)
					} else {
						throw { code: 'stale_revision', message: '这一步已无法撤销。' }
					}
					reversals.push({
						sceneId: step.sceneId,
						edit: step.inverseEdit ?? {
							kind: 'text',
							lineId: step.lineId,
							previous: step.previous,
							next: step.next,
						},
						result: result ?? {
							patch: step.patch as ScriptLinePatch,
							nvs,
							previous: step.previous,
							next: step.next,
							lineId: step.lineId,
							beforeAnchor: null,
							afterAnchor: null,
						},
						step,
					})
					scripts = scripts.map((item) =>
						item.sceneId === step.sceneId ? { ...item, nvs } : item,
					)
				}
				const snapshot = await this.writeBatch(
					model,
					reversals.map(({ sceneId, edit, result, step }) => ({
						sceneId,
						edit,
						result,
						historyOverride: {
							kind: step.kind,
							previous: step.previous || null,
							next: step.next || null,
							lineId: step.lineId,
						},
					})),
					scripts,
					'undo',
				)
				editor.undo.pop()
				editor.revision = snapshot.revision
				this.notify?.(input.chapterId, snapshot.revision, 'undo')
				// The forward batch in application order, insert edits normalized
				// for redo: the undo removed the inserted line, so redoing must
				// re-insert with the original id (reinsertion contract) rather
				// than allocate a fresh one — line ids stay stable across the
				// undo/redo round trip.
				const undone = group
					.map((step) => ({
						sceneId: step.sceneId,
						edit: this.forwardEdit(step),
					}))
					.reverse()
				return {
					chapter: snapshot,
					undoLines: this.undoLines(editor),
					undone,
				}
			},
		)
	}

	/** Shared undo-stack projection used by snapshot/open/undo outputs. */
	private undoLines(editor: OpenEditor): string[] {
		return editor.undo.map((group) =>
			group.map((step) => `${step.sceneId}:${step.lineId}`).join(','),
		)
	}

	/**
	 * Reconstruct the forward edit one undone step originally applied, in a
	 * form redo can re-apply verbatim. Steps store direction-reversed display
	 * payloads (`previous` = the post-forward state, `next` = the state undo
	 * restores); the forward edit reads them in the opposite direction:
	 * - forward insert (step kind `delete` — undoing an insert deletes the
	 *   line): redo re-inserts the same line at its original anchor with its
	 *   original id. The text carries the `#id` suffix, which the insertion
	 *   path trusts as a reinsertion of `lineId`, so line ids stay stable
	 *   across the undo/redo round trip. Cross-session equivalents invert a
	 *   persisted `insert` row whose inverse edit is a delete.
	 * - forward delete (step kind `insert` — undoing a delete re-inserts):
	 *   redo re-deletes the line. Same for a persisted `delete` row inverted
	 *   into an insert reinsertion.
	 * - forward move (step kind `move`): the step's `previous` payload holds
	 *   the forward target anchor — redo moves the block there again.
	 * - forward text/expression: redo swaps the values back.
	 */
	private forwardEdit(step: UndoStep): LineEdit {
		if (step.inverseEdit) {
			const inverse = step.inverseEdit
			if (inverse.kind === 'insert') {
				// Inverse reinserts a deleted line → forward was the delete.
				return { kind: 'delete', lineId: inverse.lineId }
			}
			if (inverse.kind === 'delete') {
				// Inverse deletes an inserted line → forward was the insert.
				// The persisted row's `next` payload (step.previous reversed)
				// is the inserted line text including the id suffix.
				const payload = structuralPayload(step.previous)
				return {
					kind: 'insert',
					afterLineId: payload?.afterLineId ?? null,
					lineId: step.lineId,
					text: payload?.text ?? step.previous,
				}
			}
			if (inverse.kind === 'move') {
				const forward = structuralPayload(step.previous)
				return {
					kind: 'move',
					lineId: step.lineId,
					afterLineId: forward?.afterLineId ?? null,
					block: forward?.block ?? [step.lineId],
				}
			}
			return {
				kind: inverse.kind,
				lineId: inverse.lineId,
				previous: inverse.next,
				next: inverse.previous,
			}
		}
		if (step.kind === 'insert')
			// Forward delete; undo re-inserted the line. Redo re-deletes it.
			return { kind: 'delete', lineId: step.lineId }
		if (step.kind === 'delete') {
			// Forward insert; undo deleted the inserted line. The step's
			// `previous` is the inserted line text (id suffix included).
			const payload = structuralPayload(step.previous)
			return {
				kind: 'insert',
				afterLineId: payload?.afterLineId ?? null,
				lineId: step.lineId,
				text: payload?.text ?? step.previous,
			}
		}
		if (step.kind === 'move') {
			const payload = structuralPayload(step.previous)
			return {
				kind: 'move',
				lineId: step.lineId,
				afterLineId: payload?.afterLineId ?? null,
				block: payload?.block ?? [step.lineId],
			}
		}
		return {
			kind: step.kind as 'text' | 'expression',
			lineId: step.lineId,
			previous: step.next,
			next: step.previous,
		}
	}

	replaceScene(
		input: CommandInput<'editor.rewriteScene'>,
		kind: string,
		change: (nvs: string) => string,
	): Promise<Snapshot> {
		return withResourceLock(
			this.project,
			`chapter:${input.chapterId}`,
			async () => {
				this.checkWork(input.workId)
				const model = await this.loadChapter(input.chapterId)
				this.checkRevision(model.snapshot, input.expectedRevision)
				const scene = model.scripts.find(
					({ sceneId }) => sceneId === input.sceneId,
				)
				if (!scene) throw { code: 'not_found', message: '找不到场景。' }
				const nvs = change(scene.nvs)
				compileEditorScript(
					model.scripts.map((item) =>
						item === scene ? { ...scene, nvs } : item,
					),
					model.options,
				)
				const { chapterId, sceneId } = input
				await writeAuditedFile(
					this.project,
					projectFiles.scene(this.chapterRef(chapterId), sceneId),
					nvs,
					() =>
						recordHistory(this.project, this.workId, {
							origin: 'agent',
							kind,
							chapterId,
							sceneId,
							previous: scene.nvs,
							next: nvs,
						}),
				)
				const { snapshot } = await this.loadChapter(chapterId)
				for (const editor of this.editors.values()) {
					if (editor.chapterId !== chapterId) continue
					if (editor.revision !== model.snapshot.revision) continue
					editor.revision = snapshot.revision
					if (!sceneId) continue
					const oldLines = scene.nvs.split(/\r?\n/)
					const newLines = nvs.split(/\r?\n/)
					const unchangedIds = new Set(
						oldLines
							.filter((line) => newLines.includes(line))
							.map((line) => line.match(/ #([0-9a-f]{4})\s*$/)?.[1])
							.filter((id): id is string => Boolean(id)),
					)
					const rebased: UndoGroup[] = []
					for (const group of [...editor.undo].reverse()) {
						// Groups undo atomically: when the rewrite overwrote any one
						// step's line the whole group loses undoability — partial
						// reversal would corrupt the batch semantics.
						const shiftedGroup: UndoStep[] = []
						let groupBroken = false
						let currentScene = nvs
						for (const step of group) {
							if (step.sceneId !== sceneId) {
								shiftedGroup.push(step)
								continue
							}
							if (groupBroken || !unchangedIds.has(step.lineId)) {
								groupBroken = true
								break
							}
							const shifted = this.rebaseUndoStep(currentScene, step)
							if (!shifted?.patch) {
								groupBroken = true
								break
							}
							try {
								currentScene = applyScriptLinePatch(currentScene, shifted.patch)
								shiftedGroup.push(shifted)
							} catch (error) {
								// A rebased patch that no longer applies means the rewrite
								// overwrote the line: drop this undo group. Any other
								// failure is a bug and must propagate.
								if (
									!(error instanceof ScriptEditError) ||
									error.code !== 'stale_revision'
								)
									throw error
								groupBroken = true
								break
							}
						}
						if (!groupBroken) rebased.push(shiftedGroup)
					}
					editor.undo = rebased.reverse()
				}
				this.notify?.(chapterId, snapshot.revision, 'rewrite')
				return snapshot
			},
		)
	}

	/**
	 * Cross-session undo (ED-6): rebuilds the undo stack from persisted
	 * history rows. Rows newest-first pair `undo` entries against the creator
	 * edit they reversed (strict LIFO); unpaired creator line edits become
	 * undo steps whose inverse is computed lazily at undo time against the
	 * live scene text — positions shifting between reconstruction and undo
	 * can never desync the stack. Agent/rewrite/image/rules rows are not
	 * invertible and end reconstruction: anything older stays history-only.
	 */
	private reconstructUndo(
		chapterId: string,
		model: Awaited<ReturnType<ProjectEditor['loadChapter']>>,
	): UndoGroup[] {
		const entries = listHistoryRows(this.project, {
			workId: this.workId,
			chapterId,
		}).entries
		const groups: UndoGroup[] = []
		let reversed = 0
		for (const entry of entries) {
			const editable =
				entry.kind === 'text' ||
				entry.kind === 'expression' ||
				entry.kind === 'insert' ||
				entry.kind === 'delete' ||
				entry.kind === 'move'
			// 规则/标记/重写/换图条目不参与配对也不是硬屏障：重写没动到
			// 的行照样能撤销——逆编辑在撤销时对活文本重新验证，行已被
			// 覆盖的条目在重建探针处自然终止。
			if (!editable || !entry.sceneId || !entry.lineId) continue
			if (entry.origin === 'undo') {
				reversed += 1
				continue
			}
			if (entry.origin !== 'creator') continue
			if (reversed > 0) {
				reversed -= 1
				continue
			}
			const step = this.inverseFromHistory(
				entry.sceneId,
				entry.lineId,
				entry.kind as EditKind,
				entry.previous,
				entry.next,
				model,
			)
			if (!step) return groups
			groups.unshift([step])
		}
		return groups
	}

	/**
	 * Lazily-applicable inverse of one persisted creator edit, or undefined
	 * when the line state no longer matches (overwritten since). Validation
	 * happens here against the current text; the inverse edit is re-validated
	 * at undo time because later undos shift positions again.
	 */
	private inverseFromHistory(
		sceneId: string,
		lineId: string,
		kind: EditKind,
		previous: string | null,
		next: string | null,
		model: Awaited<ReturnType<ProjectEditor['loadChapter']>>,
	): UndoStep | undefined {
		let inverseEdit: LineEdit | undefined
		if (kind === 'text' || kind === 'expression') {
			if (previous === null || next === null) return undefined
			inverseEdit = { kind, lineId, previous: next, next: previous }
		} else if (kind === 'insert') {
			// Undoing an insert deletes the line — but only while its text is
			// still the inserted one: a creator who edited the line afterwards
			// must not lose that edit to a silent undo of the original insert.
			const payload = structuralPayload(next)
			const insertedText = payload?.text ?? next
			const scene = model.scripts.find((script) => script.sceneId === sceneId)
			const live = scene?.nvs
				.split(/\r\n?|\n/)
				.find((raw) => raw.trimEnd().endsWith(`#${lineId}`))
			if (!live || live.trim() !== insertedText?.trim()) return undefined
			inverseEdit = { kind: 'delete', lineId }
		} else if (kind === 'delete') {
			const payload = structuralPayload(previous)
			if (!payload?.text) return undefined
			inverseEdit = {
				kind: 'insert',
				afterLineId: payload.afterLineId,
				lineId,
				text: payload.text,
			}
		} else if (kind === 'move') {
			const payload = structuralPayload(previous)
			if (!payload) return undefined
			inverseEdit = {
				kind: 'move',
				lineId,
				afterLineId: payload.afterLineId,
				block: payload.block ?? [lineId],
			}
		}
		if (!inverseEdit) return undefined
		// Feasibility probe: the inverse must apply to the current text. The
		// probe runs the edit machinery without writing; its result is
		// discarded — undo recomputes against the then-live text.
		try {
			const probe = editScriptLine(
				model.scripts,
				sceneId,
				inverseEdit,
				model.options,
			)
			void probe
		} catch (error) {
			if (error instanceof ScriptEditError) return undefined
			throw error
		}
		// History display payloads of the undo row mirror the forward row
		// with direction reversed.
		return {
			sceneId,
			lineId,
			kind,
			previous: next ?? '',
			next: previous ?? '',
			inverseEdit,
		}
	}

	private rebaseUndoStep(nvs: string, step: UndoStep): UndoStep | undefined {
		if (step.kind === 'text') {
			const lines = nvs.split(/(\r\n?|\n)/)
			const lineIndex = lines.findIndex(
				(raw, i) =>
					i % 2 === 0 &&
					raw.trim() === step.previous &&
					raw.trim().endsWith(`#${step.lineId}`),
			)
			if (lineIndex < 0) return undefined
			const raw = lines[lineIndex]
			const after = raw.replace(raw.trim(), () => step.next)
			return {
				...step,
				patch: {
					offset: lines.slice(0, lineIndex).join('').length,
					before: raw,
					after,
				},
			}
		}
		if (!step.patch) return undefined
		if (
			nvs.slice(
				step.patch.offset,
				step.patch.offset + step.patch.before.length,
			) === step.patch.before
		)
			return step
		const pos = nvs.indexOf(step.patch.before)
		if (pos < 0 || nvs.indexOf(step.patch.before, pos + 1) >= 0)
			return undefined
		return {
			...step,
			patch: { ...step.patch, offset: pos },
		}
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
		if (!editor || editor.chapterId !== input.chapterId)
			throw { code: 'not_found', message: '编辑器已关闭。' }
		return editor
	}

	/**
	 * Atomic multi-scene write of one save batch: every touched scene file
	 * plus one history row per edit commit in a single audited transaction.
	 * `historyOverride` carries the inverse-direction payload for undo rows.
	 */
	private async writeBatch(
		model: Awaited<ReturnType<ProjectEditor['loadChapter']>>,
		edits: {
			sceneId: string
			edit: LineEdit
			result: ReturnType<typeof editScriptLine>
			historyOverride?: {
				kind: string
				previous: string | null
				next: string | null
				lineId: string
			}
		}[],
		scripts: { sceneId: string; nvs: string }[],
		origin: 'creator' | 'undo',
	): Promise<Snapshot> {
		const { chapterId } = model.snapshot
		const ref = this.chapterRef(chapterId)
		const nvsByScene = new Map(scripts.map((s) => [s.sceneId, s.nvs]))
		const touched = [...new Set(edits.map((e) => e.sceneId))]
		for (const sceneId of touched)
			if (!model.scripts.some((scene) => scene.sceneId === sceneId))
				throw { code: 'not_found', message: '找不到场景。' }
		const scenes = model.snapshot.scenes.map((scene) => {
			const nvs = nvsByScene.get(scene.sceneId)
			return nvs === undefined ? scene : { ...scene, nvs }
		})
		const files = touched.map((sceneId) => {
			const nvs = nvsByScene.get(sceneId)
			if (nvs === undefined)
				throw { code: 'not_found', message: '找不到场景。' }
			return [projectFiles.scene(ref, sceneId), nvs] as readonly [
				string,
				string,
			]
		})
		const head = await writeAuditedFiles(this.project, files, () => {
			let last = ''
			for (const entry of edits) {
				const payload = this.forwardPayload(entry.edit, entry.result)
				const kind = entry.historyOverride?.kind ?? entry.edit.kind
				const previous = entry.historyOverride
					? entry.historyOverride.previous
					: payload.previous
				const next = entry.historyOverride
					? entry.historyOverride.next
					: payload.next
				const lineId = entry.historyOverride?.lineId ?? entry.result.lineId
				last = recordHistory(this.project, this.workId, {
					origin,
					kind,
					chapterId,
					sceneId: entry.sceneId,
					lineId,
					previous,
					next,
					...(kind === 'expression' && next ? { assetId: next } : {}),
				})
			}
			return last
		})
		const { snapshot } = model
		return {
			...snapshot,
			scenes,
			revision: this.revision(model.chapter, { ...snapshot, scenes }, head),
		}
	}

	/** History payload of one forward edit application. */
	private forwardPayload(
		edit: LineEdit,
		result: ReturnType<typeof editScriptLine>,
	): { previous: string | null; next: string | null } {
		if (edit.kind === 'insert')
			return {
				previous: null,
				next: JSON.stringify({
					text: result.next,
					afterLineId: edit.afterLineId,
				} satisfies StructuralPayload),
			}
		if (edit.kind === 'delete')
			return {
				previous: JSON.stringify({
					text: result.previous,
					afterLineId: result.beforeAnchor,
				} satisfies StructuralPayload),
				next: null,
			}
		if (edit.kind === 'move')
			return {
				previous: JSON.stringify({
					afterLineId: result.beforeAnchor,
					block: edit.block,
				} satisfies StructuralPayload),
				next: JSON.stringify({
					afterLineId: result.afterAnchor,
					block: edit.block,
				} satisfies StructuralPayload),
			}
		return { previous: result.previous, next: result.next }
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
		head: unknown,
	) {
		return contentRevision([
			this.workId,
			chapter,
			paragraphs,
			scenes,
			markSuggestions,
			head,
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
		const [chapter, body, { assets, speakerNames }] = await Promise.all([
			project.read(projectFiles.chapter(ref)),
			work.derivedFrom ? existing(readSource) : readSource(),
			this.resources(),
		])
		const source = body
			?.toString('utf8')
			.trimEnd()
			.split(/\r?\n\r?\n/)
		const paragraphs = chapter.paragraphIds.map((id, index) => ({
			id,
			text: source ? source[index] : '',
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
		const options = {
			assets,
			speakers: Object.keys(speakerNames),
			customMarks: Object.keys(work.settings.customMarks),
			paragraphIds: chapter.paragraphIds,
		}
		const compiled = scripts.length ? compileEditorScript(scripts, options) : []
		const scenes = scripts.map((script, index) => {
			const { from, to } = compiled[index].scene.source
			return {
				...script,
				sourceIds: chapter.paragraphIds.slice(
					chapter.paragraphIds.indexOf(from),
					chapter.paragraphIds.indexOf(to) + 1,
				),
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
			revision: this.revision(
				chapter,
				content,
				chapterHistoryHead(project, workId, chapterId),
			),
		}
		return {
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
		const assets = new Map<string, AssetRegistry['entries'][number]>()
		const names = new Map<string, string>()
		for (const scope of [
			{ level: 'series' },
			{ level: 'volume', volumeId },
			{ level: 'work', volumeId, workId },
		] as const) {
			const registry = await existing(() =>
				project.read(projectFiles.assetRegistry(scope)),
			)
			for (const entry of registry?.entries ?? []) assets.set(entry.id, entry)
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
				for (const { id, name } of entries) names.set(id, name)
			}
		}
		return {
			assets: [...assets.values()],
			speakerNames: Object.fromEntries(names),
		}
	}
}
