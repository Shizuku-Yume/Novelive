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
import { parseBinding } from '../../project/binding'
import { SourceIndex } from '../../source-index'
import { type Bible, readCommittedBible } from '../../synthesis/patch'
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
	let directory: string
	try {
		// 绑定文件第二行是作品名（project/library.ts 的格式注释）——只有
		// 第一行是工程目录；整文件内容当路径会把标题折进路径。
		directory = parseBinding(
			await readFile(join(dataDir, 'projects', workId), 'utf8'),
		).directory
	} catch (error) {
		// 绑定不存在（从书库移除、卷合并丢弃）是作品级 not_found，
		// 与 openEditorWork 一致；裸 ENOENT 漏到 UI 无法本地化。
		if (!isFsError(error, 'ENOENT')) throw error
		throw { code: 'not_found', message: '工程中找不到这部作品' }
	}
	return Project.open(directory)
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
	const rowPosition = project.database.prepare(
		`SELECT rowid FROM source_paragraph
		WHERE work_id = ? AND chapter_id = ? AND paragraph_id = ?`,
	)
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
		const hits = new Map<
			string,
			{ chapterId: string; paragraphId: string; quote: string }
		>()
		for (const name of work.chapterIds.length ? namesOf(entry) : []) {
			let cursor: string | undefined
			do {
				const page = index.search(input.workId, name, {
					chapterIds: work.chapterIds,
					limit: 100,
					...(cursor ? { cursor } : {}),
				})
				for (const hit of page.hits) {
					// The index folds latin case; occurrences keep the exact
					// case-sensitive substring semantics of the scan they replace,
					// so drop case-only false positives here (hits are few).
					if (!hit.text.includes(name)) continue
					hits.set(`${hit.chapterId}${hit.paragraphId}`, {
						chapterId: hit.chapterId,
						paragraphId: hit.paragraphId,
						quote: hit.text,
					})
				}
				cursor = page.cursor
			} while (cursor)
		}
		// Search hits come back bm25-ranked; occurrences are a reading-order
		// list, so re-establish document order — by chapter position in the
		// work, then by row order inside the chapter (the index stores rows in
		// document order, so a hit's rowid is its paragraph position).
		const positions = new Map<string, number>()
		for (const [key, hit] of hits) {
			const row = rowPosition.get(
				input.workId,
				hit.chapterId,
				hit.paragraphId,
			) as { rowid: number } | undefined
			if (row) positions.set(key, row.rowid)
		}
		const occurrences = [...hits.values()].sort((a, b) => {
			const chapterPositions =
				(chapterOrder.get(a.chapterId) ?? 0) -
				(chapterOrder.get(b.chapterId) ?? 0)
			if (chapterPositions) return chapterPositions
			return (
				(positions.get(`${a.chapterId}${a.paragraphId}`) ?? 0) -
				(positions.get(`${b.chapterId}${b.paragraphId}`) ?? 0)
			)
		})
		return { ...entry, occurrences }
	}
	const proposalIds = project.database
		.prepare(
			"SELECT proposal_id FROM proposal WHERE work_id = ? AND status = 'pending' AND kind IN ('bible','glossary') ORDER BY created_at, proposal_id",
		)
		.all(input.workId)
		.flatMap((row) => {
			const proposal = getBibleProposal(
				project,
				input.workId,
				String(row.proposal_id),
			)
			return 'volumeId' in proposal.payload &&
				proposal.payload.volumeId === input.volumeId
				? [proposal.id]
				: []
		})
	const store = new ChatStore(project.database, input.workId)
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
		proposalActions,
		defaultVolumeId: homeVolumeId,
	}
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
