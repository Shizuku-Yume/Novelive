import { isDeepStrictEqual } from 'node:util'
import { formatVersion, projectFiles } from '@novelive/format/model'
import type { OutlineSelection } from '../../contract/outline'
import type { ObjectRef } from '../../contract/refs'
import type { TaskExecution } from '../execution'
import { type DomainProject, validateDomainDocument } from '../project'
import { recordAnchorRedirect } from '../sessions'
import { remap, type SourcePlacement } from '../source'
import { moveAfter, structuralChanges } from './changes'
import {
	chapterEffects,
	checkProduction,
	type OutlinePlan,
	sourceChanged,
} from './effects'
import {
	catalog,
	type Entry,
	originalDivision,
	outlineConflict,
	outlineEntries,
	sourceRows,
	validateBases,
} from './read'

const document = (value: unknown) => `${JSON.stringify(value, null, '\t')}\n`
function skeleton(rows: Entry[]) {
	return rows.map((c) => [
		c.chapterId,
		c.title,
		c.volumeId,
		c.seq,
		c.participatesInAdaptation,
		c.paragraphs.map((p) => p.anchorId),
	])
}

export function recordOutlineRedirects(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	edits: ReadonlyMap<
		string,
		{ oldLabel: string | null; successorIds: string[] }
	>,
) {
	if (!edits.size) return
	// 旧会话可能跨过多次拆合，保留最初的名称，后继始终指向本次实际存在的章。
	const previous = project.database
		.prepare(
			"SELECT old_id,old_label,successor_ids FROM anchor_redirect WHERE work_id=? AND kind='chapter'",
		)
		.all(workId)
	for (const r of previous) {
		const ids = JSON.parse(String(r.successor_ids)) as string[]
		if (!ids.some((id) => edits.has(id))) continue
		const successors = [
			...new Set(ids.flatMap((id) => edits.get(id)?.successorIds ?? [id])),
		]
		recordAnchorRedirect(project, {
			workId,
			kind: 'chapter',
			oldId: String(r.old_id),
			oldLabel: String(r.old_label),
			successorIds: successors,
		})
	}
	// 仅为历史后继换号的章没有原会话，不占用新章可能复用的地址。
	for (const [oldId, { oldLabel, successorIds }] of edits)
		if (oldLabel !== null && !previous.some((r) => r.old_id === oldId))
			recordAnchorRedirect(project, {
				workId,
				kind: 'chapter',
				oldId,
				oldLabel,
				successorIds,
			})
}

async function chapterFiles(
	project: DomainProject,
	files: Map<string, string | null>,
	before: Entry[],
	after: Entry[],
	home: string,
) {
	const bodies = project.database.prepare(
		'SELECT a.body FROM json_each(?) j JOIN source_anchor a ON a.anchor_id=j.value ORDER BY j.key',
	)
	for (const entry of after) {
		const { chapterId, workId, volumeId, title, paragraphs } = entry
		const old = before.find((c) => c.chapterId === chapterId)
		const changed = !old || sourceChanged(old, entry)
		if (!changed && old?.title === title && old.volumeId === volumeId) continue
		const oldDoc = await project.readOptional(
			projectFiles.chapter({
				workId,
				volumeId: old?.volumeId ?? home,
				chapterId,
			}),
		)
		const doc = projectFiles.chapter({ workId, volumeId, chapterId })
		const data = {
			...(oldDoc ?? { formatVersion, chapterId, sceneIds: [], cg: [] }),
			title,
			paragraphIds: changed
				? paragraphs.map((p) => p.id)
				: (oldDoc?.paragraphIds ?? paragraphs.map((p) => p.id)),
		}
		const output = document(validateDomainDocument(doc, data))
		files.set(doc.path, output)
		if (volumeId !== home)
			files.set(
				projectFiles.chapter({ workId, volumeId: home, chapterId }).path,
				output,
			)
		if (changed && paragraphs.length) {
			const text = bodies.all(JSON.stringify(paragraphs.map((p) => p.anchorId)))
			if (text.length !== paragraphs.length)
				outlineConflict('章节原段已改变，请核对目录。')
			files.set(
				projectFiles.chapterText(chapterId),
				`${text.map((p) => p.body).join('\n\n')}\n`,
			)
			if (!old && !(await project.exists(projectFiles.chapterNotes(chapterId))))
				files.set(projectFiles.chapterNotes(chapterId), '')
		}
	}
}

export function bumpOutlineRevision(project: DomainProject, workId: string) {
	return Number(
		project.database
			.prepare(
				'UPDATE work SET outline_revision=outline_revision+1 WHERE work_id=? RETURNING outline_revision',
			)
			.get(workId)?.outline_revision,
	)
}

/** 在认领前完成整批校验；record 必须在 09 的写入事务内再次比较所有基版。 */
export async function prepareOutline(
	project: DomainProject,
	workId: string,
	selection: OutlineSelection,
	entry: 'approval' | 'impact' = 'approval',
) {
	const bases = validateBases(project, workId, selection)
	const { volumes, works } = await catalog(project)
	const initialVolumes = structuredClone(volumes)
	const series = await project.readOptional(projectFiles.series)
	const initialSeries = structuredClone(series)
	const files = new Map<string, string | null>()
	const plans = new Map<string, OutlinePlan>()
	const queued: TaskExecution[] = []
	for (const id of bases.keys()) {
		const before = outlineEntries(project, id)
		const work =
			works.find((w) => w.workId === id) ??
			outlineConflict('目录所属作品已改变。')
		plans.set(id, {
			before,
			after: structuredClone(before),
			redirects: new Map(),
			effects: [],
			assetRoutes: new Map(),
			title: work.title,
		})
	}
	const planFor = (id: string) =>
		plans.get(id) ?? outlineConflict('缺少对应作品的基版。')
	for (const edit of selection.renames ?? []) {
		const plan = planFor(edit.workId)
		const title = edit.title.trim()
		if (!title) outlineConflict('目录标题不能为空。')
		if (edit.kind === 'work') {
			// 整个工程只有这一本时，系列、卷、章里沿用旧书名的跟着一起改。
			if (works.length === 1) {
				for (const named of [...volumes, ...plan.after])
					if (named.title === plan.title) named.title = title
				if (series?.title === plan.title) series.title = title
			}
			plan.title = title
		} else if (edit.kind === 'chapter') {
			const target =
				plan.after.find((c) => c.chapterId === edit.id) ??
				outlineConflict('找不到指定章节。')
			target.title = title
		} else {
			const target =
				volumes.find((v) => v.volumeId === edit.id) ??
				outlineConflict('找不到指定分卷。')
			target.title = title
		}
	}
	for (const move of selection.moves ?? []) {
		const plan = planFor(move.workId)
		if (move.kind === 'volume')
			moveAfter(volumes, (v) => v.volumeId, move.id, move.afterId)
		else if (move.kind === 'work') {
			const volume =
				volumes.find((v) => v.workIds.includes(move.workId)) ??
				outlineConflict('找不到所属分卷。')
			moveAfter(volume.workIds, (id) => id, move.id, move.afterId)
		} else {
			const chapter =
				plan.after.find((c) => c.chapterId === move.id) ??
				outlineConflict('找不到要移动的章节。')
			const siblings = plan.after.filter((c) => c.volumeId === chapter.volumeId)
			moveAfter(siblings, (c) => c.chapterId, move.id, move.afterId)
			let n = 0
			plan.after = plan.after.map((c) =>
				c.volumeId === chapter.volumeId ? siblings[n++] : c,
			)
		}
	}
	for (const [id, plan] of plans) {
		plan.redirects = structuralChanges(
			project,
			id,
			plan.after,
			volumes,
			selection,
		)
		for (const edit of selection.participation ?? []) {
			if (edit.workId !== id) continue
			const ids =
				'chapterId' in edit
					? [edit.chapterId]
					: 'chapterIds' in edit
						? edit.chapterIds
						: plan.after
								.filter((c) => c.volumeId === edit.volumeId)
								.map((c) => c.chapterId)
			if (!ids.length) outlineConflict('参与范围没有对应章节。')
			for (const chapterId of new Set(ids)) {
				const chapter =
					plan.after.find((c) => c.chapterId === chapterId) ??
					outlineConflict('参与范围含其他作品的章节。')
				chapter.participatesInAdaptation = edit.participatesInAdaptation
			}
		}
		const home =
			works.find((w) => w.workId === id) ??
			outlineConflict('找不到目录所属作品。')
		const order = new Map(volumes.map((v, i) => [v.volumeId, i]))
		plan.after.sort(
			(a, b) => (order.get(a.volumeId) ?? 0) - (order.get(b.volumeId) ?? 0),
		)
		for (const [i, c] of plan.after.entries()) c.seq = i + 1
		plan.effects = chapterEffects(plan.before, plan.after, plan.redirects)
		queued.push(
			...checkProduction(
				project,
				id,
				plan,
				entry === 'impact' && id === workId,
			),
		)
		const relevant = (list: typeof volumes) =>
			list
				.map((v, i) => ({ ...v, index: i }))
				.filter((v) => v.workIds.includes(id))
		if (
			home.title === plan.title &&
			JSON.stringify(skeleton(plan.before)) ===
				JSON.stringify(skeleton(plan.after)) &&
			JSON.stringify(relevant(volumes)) ===
				JSON.stringify(relevant(initialVolumes))
		) {
			plans.delete(id)
			continue
		}
		const file = projectFiles.work(home.volumeId, id)
		const current = await project.readOptional(file)
		if (current)
			files.set(
				file.path,
				document({
					...current,
					title: plan.title,
					chapterIds: plan.after
						.filter((c) => c.participatesInAdaptation)
						.map((c) => c.chapterId),
				}),
			)
		await chapterFiles(project, files, plan.before, plan.after, home.volumeId)
	}
	const roots = volumes.filter((v) =>
		works.some((w) => w.volumeId === v.volumeId),
	)
	for (const volume of roots) {
		const before = initialVolumes.find((v) => v.volumeId === volume.volumeId)
		if (JSON.stringify(before) === JSON.stringify(volume)) continue
		const file = projectFiles.volume(volume.volumeId)
		files.set(
			file.path,
			document({
				...(await project.readOptional(file)),
				formatVersion,
				...volume,
			}),
		)
	}
	if (series && selection.moves?.some((m) => m.kind === 'volume') && plans.size)
		series.volumeIds = roots.map((v) => v.volumeId)
	if (series && !isDeepStrictEqual(series, initialSeries))
		files.set(projectFiles.series.path, document(series))
	return {
		files,
		plans,
		queued,
		record(): ObjectRef[] {
			validateBases(project, workId, selection)
			const writes: ObjectRef[] = []
			const placements: SourcePlacement[] = []
			for (const [id, plan] of plans) {
				const changedRevisions = new Map<string, number>()
				for (const { old, structural } of plan.effects) {
					if (structural) changedRevisions.set(old.chapterId, old.revision + 1)
					const current = project.store.getChapter(id, old.chapterId)
					if (
						current?.revision !== old.revision ||
						current.published !== old.published ||
						current.status !== old.status
					)
						outlineConflict('章节制作状态已改变，请重新预览目录。')
				}
				const old = sourceRows(project, id)
				const used = new Set(
					plan.after.flatMap((c) => c.paragraphs.map((p) => p.anchorId)),
				)
				const sectionNames = volumes.filter(
					(v) =>
						v.workIds.includes(id) &&
						!roots.includes(v) &&
						plan.after.some((c) => c.volumeId === v.volumeId),
				)
				project.database
					.prepare(
						'UPDATE work SET title=?, original_outline=coalesce(original_outline,?),outline_sections=?,updated_at=? WHERE work_id=?',
					)
					.run(
						plan.title,
						JSON.stringify(originalDivision(plan.before)),
						JSON.stringify(sectionNames),
						Date.now(),
						id,
					)
				for (const prev of plan.before)
					if (!plan.after.some((c) => c.chapterId === prev.chapterId)) {
						// 发布指针和冻结内容均依赖原章外键。合并不撤销旧发布。
						if (prev.published || prev.status !== 'pending')
							project.database
								.prepare(
									'UPDATE chapter SET participates_in_adaptation=0,priority_order=NULL,revision=revision+1 WHERE work_id=? AND chapter_id=?',
								)
								.run(id, prev.chapterId)
						else
							project.database
								.prepare('DELETE FROM chapter WHERE work_id=? AND chapter_id=?')
								.run(id, prev.chapterId)
					}
				for (const c of plan.after) {
					const { chapterId, volumeId, title, seq, paragraphs } = c
					project.store.upsertChapter({
						workId: id,
						chapterId,
						volumeId,
						title,
						seq,
						revision: changedRevisions.get(chapterId),
					})
					project.database
						.prepare(
							'UPDATE chapter SET participates_in_adaptation=? WHERE work_id=? AND chapter_id=?',
						)
						.run(Number(c.participatesInAdaptation), id, chapterId)
					if (!c.participatesInAdaptation && entry === 'approval')
						project.database
							.prepare(
								"UPDATE task_execution SET status='superseded',finished_at=? WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','held') AND json_extract(input_ref,'$.chapterId')=?",
							)
							.run(Date.now(), id, chapterId)
					placements.push({
						workId: id,
						volumeId,
						chapterId,
						chapterTitle: title,
						chapterSeq: seq,
						paragraphs,
					})
				}
				// 编排目录删章不删除原文；保留在原段检索索引，不生成改编需求。
				let ordinal = plan.after.length
				for (const c of old.values()) {
					const paragraphs = c.paragraphs.filter((p) => !used.has(p.anchorId))
					if (paragraphs.length)
						placements.push({
							workId: id,
							volumeId: c.volumeId,
							chapterId: c.chapterId,
							chapterTitle: c.title,
							chapterSeq: ++ordinal,
							paragraphs,
						})
				}
				recordOutlineRedirects(project, id, plan.redirects)
				writes.push({
					kind: 'outline',
					id,
					revision: bumpOutlineRevision(project, id),
				})
			}
			if (plans.size) remap(project.database, [...plans.keys()], placements)
			project.database
				.prepare('UPDATE work SET outline_draft=NULL WHERE work_id=?')
				.run(workId)
			return writes
		},
	}
}
