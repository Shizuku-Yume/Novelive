import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatVersion, projectFiles, type Work } from '@novelive/format/model'
import { ChatStore, type ProposalSource } from '../../chat/store'
import type { CommitApproval } from '../../chat/tools'
import type { CommandInput, CommandOutput, Proposal } from '../../contract'
import {
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { isFsError } from '../../fs-error'
import { Project } from '../../project'
import { type Binding, parseBinding } from '../../project/binding'
import { type IndexedParagraph, SourceIndex } from '../../source-index'
import { type Bible, existing, readCommittedBible } from '../../synthesis/patch'
import { prepareStaleness } from '../staleness'
import { prepareBiblePatch } from './patch'
import {
	bridgeBibleSources,
	fileFor,
	proposalActionability,
	sourceRevision,
} from './sources'

type Kind = keyof Bible
type Entry = Bible[Kind][number]
type Payload = Extract<Proposal['payload'], { kind: 'bible' | 'glossary' }>
type ApplicationResult =
	| { status: 'applied' }
	| { status: 'stale' }
	| { status: 'restricted'; reason: string }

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

export function getBibleProposal(
	project: Project,
	workId: string,
	proposalId: string,
): Proposal {
	return new ChatStore(project.database, workId).proposal(proposalId).proposal
}

export async function getBible(
	project: Project,
	input: CommandInput<'bible.get'>,
): Promise<CommandOutput<'bible.get'>> {
	const { work, chapters, homeVolumeId } = await workContext(
		project,
		input.workId,
		input.volumeId,
	)
	const bible = await readCommittedBible(project)
	project.database
		.prepare(
			'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, ?)',
		)
		.run(input.workId, work.title, Date.now())
	await bridgeBibleSources(project, input, bible, work.chapterIds)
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
	// Embedded proposals (D3): resolve each pending bible/glossary proposal
	// exactly once per bible.get — no per-proposal IPC roundtrips in the UI.
	// `proposals` is parallel to `proposalIds` (same order, same length).
	const store = new ChatStore(project.database, input.workId)
	const proposals: Proposal[] = []
	const proposalIds: string[] = []
	const pendingRows = project.database
		.prepare(
			"SELECT proposal_id FROM proposal WHERE work_id = ? AND status = 'pending' AND kind IN ('bible','glossary') ORDER BY created_at, proposal_id",
		)
		.all(input.workId)
	for (const row of pendingRows) {
		const { proposal } = store.proposal(String(row.proposal_id))
		if (
			'volumeId' in proposal.payload &&
			proposal.payload.volumeId === input.volumeId
		) {
			proposals.push(proposal)
			proposalIds.push(proposal.id)
		}
	}
	// Actionability is the same computation `proposal.get`-era consumers used:
	// per-entry source freshness, base revisions and patch validity.
	const proposalActions = Object.fromEntries(
		await Promise.all(
			proposalIds.map(async (id) => {
				const { proposal, source } = store.proposal(id)
				return [
					id,
					await proposalActionability(
						project,
						proposal,
						bible,
						chapters,
						source,
					),
				]
			}),
		),
	)
	// Conflict/review counters (D1/D3), counted per entry id, not per physical
	// row — a confirmed entry and its conflict-shadow candidate share one id.
	// An entry is conflicted when a pending proposal targets it, or when its
	// candidate version carries the quarantine `conflict` marker the synthesis
	// writes onto shadow entries, or when a candidate coexists with a confirmed
	// version of the same id (the same detection `confirmBibleBatch` uses to
	// skip). Everything else in candidate status is quietly unreviewed; the two
	// counters are mutually exclusive per entry.
	const conflicted = new Set<string>()
	for (const proposal of proposals) {
		const payload = proposal.payload
		if (payload.kind === 'bible')
			for (const change of payload.changes)
				conflicted.add(`${change.kind}/${change.entry.id}`)
		else if (payload.kind === 'glossary')
			for (const entry of payload.changes)
				conflicted.add(`glossary/${entry.id}`)
	}
	let conflictCount = 0
	let unreviewedCount = 0
	for (const kind of Object.keys(bible) as Kind[]) {
		const byId = new Map<string, Entry[]>()
		for (const entry of bible[kind]) {
			const versions = byId.get(entry.id) ?? []
			versions.push(entry)
			byId.set(entry.id, versions)
		}
		for (const [id, versions] of byId) {
			const hasCandidate = versions.some(
				(entry) => entry.status === 'candidate',
			)
			const markedConflict = versions.some(
				(entry) => typeof entry.conflict === 'string' && entry.conflict !== '',
			)
			// Coexistence means a shadow candidate next to its confirmed twin —
			// a lone confirmed entry is not a conflict.
			const shadowCoexists =
				hasCandidate && versions.some((entry) => entry.status === 'confirmed')
			if (conflicted.has(`${kind}/${id}`) || markedConflict || shadowCoexists)
				conflictCount++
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
		proposalIds,
		proposals,
		conflictCount,
		unreviewedCount,
		proposalActions,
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
		paragraphs: IndexedParagraph[]
		title: string
		hasScript: boolean
		position: number
		sameWork: boolean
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
					paragraphs: index.paragraphs(loc.workId, [chapterId]),
					title: chapter.title,
					hasScript: loc.workId === input.workId && chapter.sceneIds.length > 0,
					position: loc.position,
					sameWork: loc.workId === input.workId,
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
		const at = info.paragraphs.findIndex(
			(row) => row.paragraphId === ref.paragraphId,
		)
		if (at === -1) continue
		const row = info.paragraphs[at]
		paragraphs.push({
			chapterId: ref.chapterId,
			paragraphId: ref.paragraphId,
			chapterIndex: info.position,
			chapterTitle: info.title,
			text: row.text,
			...(at > 0 ? { before: info.paragraphs[at - 1].text } : {}),
			...(at < info.paragraphs.length - 1
				? { after: info.paragraphs[at + 1].text }
				: {}),
			hasScript: info.hasScript,
		})
	}
	return { paragraphs }
}

async function apply(
	project: Project,
	proposal: Proposal,
	payload: Payload,
	source?: ProposalSource,
	commitApproval?: CommitApproval,
): Promise<ApplicationResult> {
	const before = await readCommittedBible(project)
	const { chapters } = await workContext(
		project,
		proposal.workId,
		payload.volumeId,
	)
	const action = await proposalActionability(
		project,
		proposal,
		before,
		chapters,
		source,
	)
	if (!action.canApprove)
		return action.status === 'restricted'
			? { status: 'restricted', reason: action.reason }
			: { status: 'stale' }
	const { after, touched } = prepareBiblePatch(before, payload, chapters)
	const writes = new Map<string, Entry[]>()
	for (const kind of touched) {
		if (kind === 'character' || kind === 'location') {
			for (const entry of [...before[kind], ...after[kind]])
				writes.set(
					fileFor(kind, entry.id),
					after[kind].filter(({ id }) => id === entry.id),
				)
		} else writes.set(fileFor(kind, ''), after[kind])
	}
	const updateStaleness = await prepareStaleness(project, before, after)
	await writeAuditedFiles(
		project,
		[...writes].map(([path, entries]) => [
			path,
			`${JSON.stringify({ formatVersion, entries }, null, '\t')}\n`,
		]),
		() => {
			updateStaleness()
			commitApproval?.(project.database)
		},
	)
	return { status: 'applied' }
}

export async function applyBibleProposal(
	project: Project,
	proposal: Proposal,
	commitApproval?: CommitApproval,
): Promise<ApplicationResult> {
	const payload = proposal.payload
	if (payload.kind !== 'bible' && payload.kind !== 'glossary')
		throw { code: 'unsupported', message: '不是设定或术语候选' }
	return withResourceLock(project, 'bible', async () => {
		const { source } = new ChatStore(
			project.database,
			proposal.workId,
		).proposal(proposal.id)
		return apply(project, proposal, payload, source, commitApproval)
	})
}
