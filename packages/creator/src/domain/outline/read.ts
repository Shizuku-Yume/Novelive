import { projectFiles } from '@novelive/format/model'
import type { OutlineSelection, OutlineSnapshot } from '../../contract/outline'
import type { SourceAnchor } from '../../contract/source'
import { type DomainProject, DomainProjectError } from '../project'
import { paragraphCitation } from '../source'

export function outlineConflict(message: string): never {
	throw new DomainProjectError('conflict', message)
}

export function outlineRevision(project: DomainProject, workId: string) {
	const row = project.database
		.prepare('SELECT outline_revision FROM work WHERE work_id=?')
		.get(workId)
	if (!row)
		throw new DomainProjectError('not_found', '找不到此目录所属的作品。')
	return Number(row.outline_revision)
}

export function validateBases(
	project: DomainProject,
	workId: string,
	selection: OutlineSelection,
) {
	const bases = new Map(
		selection.baseRevisions.map((b) => [b.workId, b.outlineRevision]),
	)
	if (bases.size !== selection.baseRevisions.length || !bases.has(workId))
		outlineConflict('请带上当前作品的目录基版。')
	for (const [id, rev] of bases)
		if (outlineRevision(project, id) !== rev)
			outlineConflict('目录基版已改变，请对照新版重新应用草稿。')
	const all = project.store.listWorks()
	for (const edit of [
		...(selection.renames ?? []),
		...(selection.moves ?? []),
		...(selection.participation ?? []),
		...(selection.changes ?? []),
	]) {
		if (!bases.has(edit.workId)) outlineConflict('目录变动缺少对应作品的基版。')
		const owner = all.find((w) => w.workId === edit.workId)
		if (!owner) outlineConflict('找不到变动所属的作品。')
		if (!('id' in edit)) continue
		const move = 'afterId' in edit
		if (edit.kind === 'work' && edit.id !== owner.workId)
			outlineConflict('作品与目录身份不符。')
		if (
			edit.kind === 'volume' &&
			owner.volumeId !== edit.id &&
			!project.store
				.listChapters(owner.workId)
				.some((c) => c.volumeId === edit.id)
		)
			outlineConflict('分卷与目录身份不符。')
		const required =
			edit.kind === 'volume'
				? all.filter((w) => move || w.volumeId === edit.id)
				: edit.kind === 'work' && move
					? all.filter((w) => w.volumeId === owner.volumeId)
					: []
		if (required.some((w) => !bases.has(w.workId)))
			outlineConflict('共享卷名或排序变动必须带齐受影响作品的目录基版。')
	}
	return bases
}

export type Paragraph = SourceAnchor & {
	anchorId: number
	id: string
}
export type Entry = {
	workId: string
	chapterId: string
	volumeId: string
	title: string
	seq: number
	revision: number
	published: boolean
	status: string
	participatesInAdaptation: boolean
	paragraphs: Paragraph[]
}
export function sourceRows(project: DomainProject, workId: string) {
	const locations = project.database
		.prepare(`SELECT l.anchor_id AS anchorId,l.chapter_id AS chapterId,l.volume_id AS volumeId,
 l.chapter_title AS title,l.chapter_seq AS seq,l.paragraph_id AS id,a.source_work_id AS sourceWorkId,
 a.import_id AS importId,a.original_chapter_id AS originalChapterId,a.original_paragraph_id AS originalParagraphId
 FROM source_location l JOIN source_anchor a USING(anchor_id) WHERE l.work_id=? ORDER BY l.chapter_seq,l.paragraph_seq`)
		.all(workId) as unknown as Array<
		Paragraph & {
			chapterId: string
			volumeId: string
			title: string
			seq: number
		}
	>
	const groups = new Map<string, Entry>()
	for (const { chapterId, volumeId, title, seq, ...p } of locations) {
		if (!groups.has(chapterId))
			groups.set(chapterId, {
				workId,
				chapterId,
				volumeId,
				title,
				seq,
				revision: 1,
				published: false,
				status: 'pending',
				participatesInAdaptation: false,
				paragraphs: [],
			})
		groups.get(chapterId)?.paragraphs.push(p)
	}
	return groups
}

// 合章后旧发布仍以原章为外键。只退役不再指向自己的原章，
// 不参与改编但仍在目录里的章（包括拆章后的原章）照常可见。
const inOutline = `NOT EXISTS (
 SELECT 1 FROM anchor_redirect d WHERE c.participates_in_adaptation=0
 AND d.work_id=c.work_id AND d.kind='chapter' AND d.old_id=c.chapter_id
 AND NOT EXISTS (SELECT 1 FROM json_each(d.successor_ids) WHERE value=c.chapter_id))`

export function outlineOrder(project: DomainProject, workId: string) {
	const skipped = new Set<string>()
	const retired = new Set<string>()
	const inactive = project.database
		.prepare(`SELECT c.chapter_id, ${inOutline} AS visible FROM chapter c
 WHERE c.work_id=? AND c.participates_in_adaptation=0`)
		.all(workId)
	for (const row of inactive) {
		const ids = row.visible ? skipped : retired
		ids.add(String(row.chapter_id))
	}
	const chapters = project.store.listChapters(workId)
	return {
		chapters: retired.size
			? chapters.filter((c) => !retired.has(c.chapterId))
			: chapters,
		skipped,
	}
}

function chapterRows(
	project: DomainProject,
	workId: string,
	volumeId?: string,
	limit = -1,
	start = 0,
) {
	const rows = project.database
		.prepare(`SELECT c.chapter_id,c.volume_id,c.title,c.seq,c.revision,c.published,c.status,c.participates_in_adaptation
 FROM chapter c WHERE c.work_id=? ${volumeId ? 'AND c.volume_id=?' : ''} AND ${inOutline}
 ORDER BY c.seq,c.chapter_id LIMIT ? OFFSET ?`)
		.all(workId, ...(volumeId ? [volumeId] : []), limit, start)
	return rows.map((c) => ({
		workId,
		chapterId: String(c.chapter_id),
		volumeId: String(c.volume_id),
		title: String(c.title),
		seq: Number(c.seq),
		revision: Number(c.revision),
		status: String(c.status),
		published: c.published === 1,
		participatesInAdaptation: c.participates_in_adaptation === 1,
	}))
}

export function outlineEntries(
	project: DomainProject,
	workId: string,
): Entry[] {
	const groups = sourceRows(project, workId)
	return chapterRows(project, workId).map((c) => ({
		...c,
		paragraphs: groups.get(c.chapterId)?.paragraphs ?? [],
	}))
}

export function adaptationChapters(project: DomainProject, workId: string) {
	const priority = new Map(
		project.database
			.prepare(
				'SELECT chapter_id,priority_order FROM chapter WHERE work_id=? AND participates_in_adaptation=1',
			)
			.all(workId)
			.map((r) => [String(r.chapter_id), r.priority_order]),
	)
	return project.store
		.listChapters(workId)
		.filter((c) => priority.has(c.chapterId))
}
export function orderedChapters(
	project: DomainProject,
	workId: string,
	chapters = adaptationChapters(project, workId),
) {
	const priorities = new Map(
		project.database
			.prepare(
				'SELECT chapter_id,priority_order FROM chapter WHERE work_id=? AND priority_order IS NOT NULL',
			)
			.all(workId)
			.map((r) => [String(r.chapter_id), Number(r.priority_order)]),
	)
	return chapters.sort(
		(a, b) =>
			(priorities.get(a.chapterId) ?? Infinity) -
				(priorities.get(b.chapterId) ?? Infinity) || a.seq - b.seq,
	)
}

export function originalDivision(entries: Entry[]) {
	return entries.map(
		({ workId, chapterId, title, volumeId, seq, paragraphs }) => ({
			workId,
			chapterId,
			title,
			volumeId,
			seq,
			anchors: paragraphs.map((p) => p.anchorId),
		}),
	)
}
export function initialDivision(
	project: DomainProject,
	workId: string,
	entries: Entry[],
) {
	const row = project.database
		.prepare('SELECT original_outline FROM work WHERE work_id=?')
		.get(workId)
	return row?.original_outline
		? (JSON.parse(String(row.original_outline)) as ReturnType<
				typeof originalDivision
			>)
		: originalDivision(entries)
}

export function readOutlineDraft(project: DomainProject, workId: string) {
	const row = project.database
		.prepare('SELECT outline_draft FROM work WHERE work_id=?')
		.get(workId)
	return row?.outline_draft
		? (JSON.parse(String(row.outline_draft)) as OutlineSelection)
		: null
}
export function saveOutlineDraft(
	project: DomainProject,
	workId: string,
	itemId: string,
	selection: OutlineSelection | null,
) {
	const item = project.database
		.prepare(`SELECT 1 FROM crew_item i JOIN proposal p ON i.work_id=p.work_id AND i.item_id=p.item_id
 WHERE i.work_id=? AND i.item_id=? AND i.status='open' AND p.status='pending' AND p.decision_kind='outline'`)
		.get(workId, itemId)
	if (!item) outlineConflict('该目录已处理，不能改写当前草稿。')
	project.database
		.prepare('UPDATE work SET outline_draft=? WHERE work_id=?')
		.run(selection ? JSON.stringify(selection) : null, workId)
}

export async function catalog(project: DomainProject) {
	const works = project.store.listWorks()
	const series = await project.readOptional(projectFiles.series)
	const ids = new Set([
		...(series?.volumeIds ?? []),
		...works.map((w) => w.volumeId),
	])
	const volumes: OutlineSnapshot['volumes'] = []
	for (const volumeId of ids) {
		const doc = await project.readOptional(projectFiles.volume(volumeId))
		const inVolume = works.filter((w) => w.volumeId === volumeId)
		const workIds = [
			...new Set([...(doc?.workIds ?? []), ...inVolume.map((w) => w.workId)]),
		]
		if (inVolume.length)
			volumes.push({ volumeId, title: doc?.title ?? '未命名卷', workIds })
	}
	const rows = project.database
		.prepare(
			'SELECT outline_sections FROM work WHERE outline_sections IS NOT NULL',
		)
		.all()
	for (const row of rows) {
		const sections = JSON.parse(
			String(row.outline_sections),
		) as OutlineSnapshot['volumes']
		for (const section of sections)
			if (!volumes.some((v) => v.volumeId === section.volumeId))
				volumes.push(section)
	}
	const order = [...new Set(volumes.flatMap((v) => v.workIds))]
	return {
		volumes,
		works: works
			.sort((a, b) => order.indexOf(a.workId) - order.indexOf(b.workId))
			.map(({ workId, volumeId, title }) => ({ workId, volumeId, title })),
	}
}

export async function readOutline(
	project: DomainProject,
	input: { workId: string; volumeId?: string; cursor?: string; limit?: number },
): Promise<OutlineSnapshot> {
	const { workId, volumeId, limit = 40, cursor = '0' } = input
	const start = Number(cursor)
	if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(start))
		outlineConflict('请选择有效的目录位置。')
	const shape = await catalog(project)
	const db = project.database
	const args = volumeId ? [workId, volumeId] : [workId]
	const filter = volumeId ? 'AND c.volume_id=?' : ''
	const total = Number(
		db
			.prepare(
				`SELECT count(*) AS n FROM chapter c WHERE c.work_id=? ${filter} AND ${inOutline}`,
			)
			.get(...args)?.n,
	)
	const playerChapterIds = db
		.prepare(
			`SELECT c.chapter_id FROM chapter c WHERE c.work_id=? ${filter} AND c.participates_in_adaptation=1 ORDER BY c.seq,c.chapter_id`,
		)
		.all(...args)
		.map((r) => String(r.chapter_id))
	const page = chapterRows(project, workId, volumeId, limit, start)
	// 先取章节页，再按该页身份查段数和首段。仅首段出处需要正文（UTF-16 偏移）。
	const count = db.prepare(
		'SELECT count(*) n FROM source_location WHERE work_id=? AND chapter_id=?',
	)
	const first = db.prepare(
		'SELECT paragraph_id FROM source_location WHERE work_id=? AND chapter_id=? ORDER BY paragraph_seq LIMIT 1',
	)
	const plots = new Map<string, string>()
	let overview = ''
	for (const id of new Set(page.map((c) => c.volumeId))) {
		const skeleton = await project.readOptional(projectFiles.skeleton(id))
		overview ||= skeleton?.overview ?? ''
		for (const { chapterId, progress } of skeleton?.chapters ?? [])
			plots.set(`${id}/${chapterId}`, progress)
	}
	const cast = db
		.prepare(
			`SELECT DISTINCT b.body->>'$.name' AS name FROM bible_object b JOIN work w ON w.work_id=?
 WHERE b.domain='character' AND b.body->>'$.major'=1
 AND b.scope IN ('','volumes/'||w.volume_id||'/','volumes/'||w.volume_id||'/works/'||w.work_id||'/')`,
		)
		.all(workId)
		.map((r) => String(r.name))
	const chapters = page.map(({ status: _, ...c }) => {
		const id = first.get(workId, c.chapterId)?.paragraph_id
		return {
			...c,
			paragraphCount: Number(count.get(workId, c.chapterId)?.n),
			summary: plots.get(`${c.volumeId}/${c.chapterId}`),
			...(id
				? { citation: paragraphCitation(db, workId, c.chapterId, String(id)) }
				: {}),
		}
	})
	// 原目录只投影标题与身份，拆合原段表只在正式编排时装配。
	const original = db
		.prepare(
			'SELECT original_outline IS NOT NULL AS saved FROM work WHERE work_id=?',
		)
		.get(workId)?.saved
		? (db
				.prepare(`SELECT w.work_id AS workId, j.value->>'$.chapterId' AS chapterId,
 j.value->>'$.title' AS title,j.value->>'$.volumeId' AS volumeId,j.value->>'$.seq' AS seq
 FROM work w, json_each(w.original_outline) j WHERE w.work_id=? ${volumeId ? "AND j.value->>'$.volumeId'=?" : ''}
 LIMIT ? OFFSET ?`)
				.all(...args, limit, start) as OutlineSnapshot['original'])
		: page.map(({ workId, chapterId, title, volumeId, seq }) => ({
				workId,
				chapterId,
				title,
				volumeId,
				seq,
			}))
	const end = start + page.length
	return {
		workId,
		overview: overview || undefined,
		cast,
		...shape,
		baseRevisions: shape.works.map((w) => ({
			workId: w.workId,
			outlineRevision: outlineRevision(project, w.workId),
		})),
		total,
		nextCursor: end < total ? String(end) : null,
		chapters,
		original,
		adaptationCount: playerChapterIds.length,
		firstChapterId: playerChapterIds[0] ?? null,
		playerChapterIds,
		draft: readOutlineDraft(project, workId),
	}
}
