import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles, type Work } from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import { type IndexedParagraph, SourceIndex } from '../../domain/source'
import { existing, isFsError } from '../../fs-error'
import { type Binding, Project, parseBinding } from '../../project'
import { type Bible, readCommittedBible } from '../patch'
import { sourceRevision } from './sources'

type Kind = keyof Bible
type Entry = Bible[Kind][number]

export function bibleRevision(bible: Bible): string {
	return sourceRevision(bible)
}

export async function openBibleProject(dataDir: string, workId: string) {
	let binding: Binding
	try {
		// 绑定第一行是工程目录（可选第二行作品名，parseBinding 已剥离）。
		binding = parseBinding(
			await readFile(join(dataDir, 'projects', workId), 'utf8'),
		)
	} catch (error) {
		// 绑定不存在（从书库移除、卷合并丢弃）是作品级 not_found，
		// 与 openEditorWork 一致；裸 ENOENT 漏到 UI 无法本地化。
		if (!isFsError(error, 'ENOENT')) throw error
		throw { code: 'not_found', message: '工程中找不到这部作品' }
	}
	return Project.open(binding.directory)
}

async function workContext(
	project: Project,
	workId: string,
	volumeId?: string,
) {
	const series = await project.read(projectFiles.series)
	const chapters = new Set<string>()
	let selected: Work | undefined
	// 作品的归属卷：扫描全部卷得出，与请求里的卷参数无关——
	// 设定集页用它做缺省卷，而不是硬编码第一卷。
	let homeVolumeId: string | undefined
	for (const id of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(id))
		for (const candidateId of volume.workIds) {
			const work = await project.read(projectFiles.work(id, candidateId))
			for (const chapterId of work.chapterIds) chapters.add(chapterId)
			if (candidateId === workId) {
				homeVolumeId ??= id
				if (!volumeId || id === volumeId) selected = work
			}
		}
	}
	if (selected && homeVolumeId)
		return { work: selected, chapters, homeVolumeId }
	throw { code: 'not_found', message: '工程中找不到这部作品或卷' }
}

export async function getBible(
	project: Project,
	input: CommandInput<'bible.get'>,
): Promise<CommandOutput<'bible.get'>> {
	const { work, homeVolumeId } = await workContext(
		project,
		input.workId,
		input.volumeId,
	)
	const bible = await readCommittedBible(project)
	const now = Date.now()
	project.database
		.prepare(
			`INSERT OR IGNORE INTO work (
				work_id, volume_id, title, status, revision, metadata_json, created_at, updated_at
			) VALUES (?, ?, ?, 'idle', 1, '{}', ?, ?)`,
		)
		.run(input.workId, homeVolumeId, work.title, now, now)
	const index = new SourceIndex(project.database)
	const chapterOrder = new Map(
		work.chapterIds.map((chapterId, position) => [chapterId, position]),
	)
	// Short names (under three characters) cannot use the trigram index;
	// they filter one shared scan of the work's paragraphs instead of
	// re-reading every paragraph per entry.
	let allParagraphs: IndexedParagraph[] | undefined
	function paragraphsWith(names: readonly string[]): IndexedParagraph[] {
		if (!names.length || !work.chapterIds.length) return []
		let candidates: IndexedParagraph[]
		if (names.some((name) => name.length < 3)) {
			allParagraphs ??= index.paragraphs(input.workId, work.chapterIds)
			candidates = allParagraphs
		} else
			candidates = index.paragraphsMatchingAny(
				input.workId,
				names,
				work.chapterIds,
			)
		// The index folds latin case; occurrences keep exact case-sensitive
		// substring semantics.
		return candidates.filter((row) =>
			names.some((name) => row.text.includes(name)),
		)
	}
	function namesOf(entry: Entry): string[] {
		const record = entry as Entry & Record<string, unknown>
		const names = ['name', 'originalName', 'original', 'written'].flatMap(
			(field) =>
				typeof record[field] === 'string' && record[field]
					? [record[field] as string]
					: [],
		)
		if ('aliases' in entry && Array.isArray(entry.aliases))
			names.push(...entry.aliases)
		return [...new Set(names)]
	}
	function locate<T extends Entry>(entry: T): T {
		// Occurrences are a reading-order list: chapter position in the work,
		// then row order inside the chapter (the index stores a chapter's
		// rows in document order, so rowid is the paragraph position).
		const occurrences = paragraphsWith(namesOf(entry))
			.sort(
				(a, b) =>
					(chapterOrder.get(a.chapterId) ?? 0) -
						(chapterOrder.get(b.chapterId) ?? 0) || a.rowid - b.rowid,
			)
			.map(({ chapterId, paragraphId, text }) => ({
				chapterId,
				paragraphId,
				quote: text,
			}))
		return { ...entry, occurrences }
	}
	// Conflict/review counters (D1/D3), counted per entry id, not per physical
	// row — a confirmed entry and its conflict-shadow candidate share one id.
	let conflictCount = 0
	let unreviewedCount = 0
	for (const kind of Object.keys(bible) as Kind[]) {
		const byId = new Map<string, Entry[]>()
		for (const entry of bible[kind]) {
			const versions = byId.get(entry.id) ?? []
			versions.push(entry)
			byId.set(entry.id, versions)
		}
		for (const [, versions] of byId) {
			const hasCandidate = versions.some(
				(entry) => entry.status === 'candidate',
			)
			const markedConflict = versions.some(
				(entry) => typeof entry.conflict === 'string' && entry.conflict !== '',
			)
			const shadowCoexists =
				hasCandidate && versions.some((entry) => entry.status === 'confirmed')
			if (markedConflict || shadowCoexists) conflictCount++
			else if (hasCandidate) unreviewedCount++
		}
	}
	return {
		revision: bibleRevision(bible),
		characters: bible.character.map(locate),
		locations: bible.location.map(locate),
		relations: bible.relation.map(locate),
		timeline: bible.timeline.map(locate),
		foreshadowing: bible.foreshadowing.map(locate),
		styles: bible.style.map(locate),
		glossary: bible.glossary.map(locate),
		proposalIds: [],
		proposals: [],
		conflictCount,
		unreviewedCount,
		proposalActions: {},
		defaultVolumeId: homeVolumeId,
	}
}

/**
 * `bible.sourceParagraphs`：设定集出处引用背后的原文段（出处气泡引用一段
 * 原文加前后邻段）。SourceIndex 一次载入一章的全部段落（同一章多个引用
 * 只查一次），按文档顺序取前后邻段；引用已失效（章节/段落消失）静默跳过，
 * 结果保持输入顺序。
 */
export async function readSourceParagraphs(
	project: Project,
	input: CommandInput<'bible.sourceParagraphs'>,
): Promise<CommandOutput<'bible.sourceParagraphs'>> {
	const { work, homeVolumeId } = await workContext(project, input.workId)
	const index = new SourceIndex(project.database)
	// 系列级设定集的出处可能指向同工程里其他卷/作品的章节（如第 1 卷的 ch0002）。
	// 优先在当前作品查找，找不到时回退扫描同工程的其他作品，避免原文弹窗空白。
	const locations = new Map<
		string,
		{ volumeId: string; workId: string; position: number }
	>()
	for (const [position, chapterId] of work.chapterIds.entries()) {
		locations.set(chapterId, {
			volumeId: homeVolumeId,
			workId: input.workId,
			position,
		})
	}
	const missingInWork = input.refs.some((ref) => !locations.has(ref.chapterId))
	if (missingInWork) {
		const series = await existing(() => project.read(projectFiles.series))
		for (const volId of series?.volumeIds ?? []) {
			const vol = await existing(() => project.read(projectFiles.volume(volId)))
			for (const otherWorkId of vol?.workIds ?? []) {
				if (otherWorkId === input.workId) continue
				const other = await existing(() =>
					project.read(projectFiles.work(volId, otherWorkId)),
				)
				for (const [position, chapterId] of (
					other?.chapterIds ?? []
				).entries()) {
					if (!locations.has(chapterId)) {
						locations.set(chapterId, {
							volumeId: volId,
							workId: otherWorkId,
							position,
						})
					}
				}
			}
		}
	}
	type ChapterInfo = {
		workId: string
		title: string
		hasScript: boolean
		position: number
	}
	const chapterCache = new Map<string, Promise<ChapterInfo | undefined>>()
	const chapterInfo = (chapterId: string) => {
		let pending = chapterCache.get(chapterId)
		if (!pending) {
			pending = (async (): Promise<ChapterInfo | undefined> => {
				const loc = locations.get(chapterId)
				if (!loc) return undefined
				const chapter = await existing(() =>
					project.read(
						projectFiles.chapter({
							volumeId: loc.volumeId,
							workId: loc.workId,
							chapterId,
						}),
					),
				)
				if (!chapter) return undefined
				return {
					workId: loc.workId,
					title: chapter.title,
					hasScript: loc.workId === input.workId && chapter.sceneIds.length > 0,
					position: loc.position,
				}
			})()
			chapterCache.set(chapterId, pending)
		}
		return pending
	}
	const paragraphs: CommandOutput<'bible.sourceParagraphs'>['paragraphs'] = []
	for (const ref of input.refs) {
		const info = await chapterInfo(ref.chapterId)
		if (!info) continue
		const page = index.readParagraphPage(info.workId, ref.chapterId, {
			anchorParagraphId: ref.paragraphId,
			before: 1,
			after: 1,
		})
		if (page.anchorIndex === undefined) continue
		const row = page.paragraphs[page.anchorIndex]
		const before =
			page.anchorIndex > 0
				? page.paragraphs[page.anchorIndex - 1]?.text
				: undefined
		const after =
			page.anchorIndex < page.paragraphs.length - 1
				? page.paragraphs[page.anchorIndex + 1]?.text
				: undefined
		paragraphs.push({
			chapterId: ref.chapterId,
			paragraphId: ref.paragraphId,
			chapterIndex: info.position,
			chapterTitle: info.title,
			text: row.text,
			...(before !== undefined ? { before } : {}),
			...(after !== undefined ? { after } : {}),
			hasScript: info.hasScript,
		})
	}
	return { paragraphs }
}
