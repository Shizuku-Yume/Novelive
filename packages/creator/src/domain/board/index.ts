import type { SQLInputValue } from 'node:sqlite'
import type { BoardStep } from '../../contract/board'
import type { CommandInput } from '../../contract/commands'
import { onlyPlaceholderFailures } from '../execution'
import { openItems } from '../items'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../project'
export function projectionSeq(project: DomainProject, workId: string) {
	const row = project.database
		.prepare('SELECT projection_seq FROM work WHERE work_id=?')
		.get(workId)
	if (!row) throw new DomainProjectError('not_found', '找不到作品。')
	return Number(row.projection_seq)
}
function totals(project: DomainProject, workId: string) {
	const [row] = project.database
		.prepare(`SELECT count(*) AS total,count(p.publication_id) AS published,
 count(*) FILTER(WHERE p.chapter_revision<c.revision) AS outdated,
 count(*) FILTER(WHERE c.status='needs_attention') AS attention,coalesce(sum(json_array_length(p.placeholder_ids)),0) AS placeholders
 FROM chapter c LEFT JOIN chapter_publication p ON p.publication_id=c.publication_id
 WHERE c.work_id=? AND c.participates_in_adaptation=1`)
		.all(workId)
	return {
		total: Number(row.total),
		published: Number(row.published),
		playable: Number(row.published),
		outdated: Number(row.outdated),
		needsAttention: Number(row.attention),
		placeholderCount: Number(row.placeholders),
	}
}
export function boardDelta(
	project: DomainProject,
	workId: string,
	after: number,
) {
	const seq = projectionSeq(project, workId)
	if (seq === after) return
	const chapterIds = project.database
		.prepare(
			'SELECT chapter_id FROM chapter WHERE work_id=? AND projection_seq>? ORDER BY seq,chapter_id',
		)
		.all(workId, after)
		.map((r) => String(r.chapter_id))
	return {
		workId,
		seq,
		chapterIds,
		changedScopes: [workId, ...chapterIds],
		totals: totals(project, workId),
	}
}
export function boardOverview(project: DomainProject, workId: string) {
	const db = project.database
	const controls = db
		.prepare(
			'SELECT manual_stop,resume_required,production_requested,projection_seq FROM work WHERE work_id=?',
		)
		.get(workId)
	if (!controls) throw new DomainProjectError('not_found', '找不到作品。')
	const preparation = db
		.prepare(`SELECT step_id,scope_id,status FROM workflow_step_state WHERE work_id=? AND scope_id=?
 UNION ALL SELECT step_id,scope_id,status FROM workflow_gate WHERE work_id=? AND status!='superseded' AND scope_id=?`)
		.all(workId, workId, workId, workId)
	const stages = new Map(
		preparation.map((r) => [
			String(r.step_id),
			{
				stepId: String(r.step_id),
				scopeId: String(r.scope_id),
				status: String(r.status),
			},
		]),
	)
	return {
		seq: Number(controls.projection_seq),
		totals: totals(project, workId),
		actionableCount: openItems(project, workId).length,
		controls: {
			stopped: Boolean(controls.manual_stop),
			resumeRequired: Boolean(controls.resume_required),
			requested: Boolean(controls.production_requested),
		},
		preparation: Array.from(stages.values()),
	}
}
export function chapterAssetIds(
	project: DomainProject,
	workId: string,
	chapterId: string,
) {
	return project.database
		.prepare(`SELECT asset_id FROM chapter_asset_ref WHERE work_id=? AND chapter_id=?
 UNION SELECT asset_id FROM asset_attempt WHERE work_id=? AND chapter_id=?
 UNION SELECT asset_id FROM asset WHERE work_id=? AND json_extract(metadata_json,'$.chapterId')=? ORDER BY 1`)
		.all(workId, chapterId, workId, chapterId, workId, chapterId)
		.map((r) => String(r.asset_id))
}
export function chaptersPage(
	project: DomainProject,
	input: CommandInput<'crew.chapters'>,
) {
	const { workId, status, query, volumeId, cursor, limit = 40 } = input
	if (!project.store.getWork(workId))
		throw new DomainProjectError('not_found', '找不到作品。')
	const db = project.database
	const where = ['c.work_id=?', 'c.participates_in_adaptation=1']
	const values: SQLInputValue[] = [workId]
	if (volumeId) {
		where.push('c.volume_id=?')
		values.push(volumeId)
	}
	if (status) {
		where.push('c.status=?')
		values.push(status)
	}
	if (query?.trim()) {
		where.push('instr(lower(c.title),lower(?))>0')
		values.push(query.trim())
	}
	const total = Number(
		db
			.prepare(`SELECT count(*) n FROM chapter c WHERE ${where.join(' AND ')}`)
			.get(...values)?.n,
	)
	if (cursor) {
		const previous = db
			.prepare(
				'SELECT seq,chapter_id FROM chapter WHERE work_id=? AND chapter_id=?',
			)
			.get(workId, cursor)
		if (!previous)
			throw new DomainProjectError('invalid_document', '章节游标与作品不符。')
		where.push('(c.seq,c.chapter_id)>(?,?)')
		values.push(previous.seq, previous.chapter_id)
	}
	const page = db
		.prepare(`SELECT c.chapter_id,c.priority_order,p.publication_id,json_array_length(p.placeholder_ids) placeholders
 FROM chapter c LEFT JOIN chapter_publication p ON p.publication_id=c.publication_id
 WHERE ${where.join(' AND ')} ORDER BY c.seq,c.chapter_id LIMIT ?`)
		.all(...values, limit + 1)
	const more = page.length > limit
	if (more) page.pop()
	const chapters = project.store.listChapters(
		workId,
		page.map((r) => String(r.chapter_id)),
	)
	const items = openItems(project, workId)
	const rows = chapters.map((chapter, index) => {
		const r = page[index]
		const { chapterId, volumeId, title, status, seq, revision } = chapter
		const published = Boolean(r.publication_id)
		const itemIds = items
			.filter((i) => i.chapterId === chapterId)
			.map((i) => i.itemId)
		const assets = db
			.prepare(`SELECT r.asset_id,a.file_path,a.kind,json_extract(a.metadata_json,'$.chapterId') home,a.status,a.current_content_json,t.status AS attempt,t.candidate_id,t.supervisor_id,json_extract(t.input_ref,'$.skipInspection') skip
 FROM (SELECT DISTINCT asset_id FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? UNION SELECT asset_id FROM asset_attempt WHERE work_id=? AND chapter_id=?) r
 LEFT JOIN asset a ON a.work_id=? AND a.asset_id=r.asset_id
 LEFT JOIN asset_attempt t ON t.rowid=(SELECT rowid FROM asset_attempt WHERE work_id=a.work_id AND asset_id=a.asset_id ORDER BY created_at DESC,rowid DESC LIMIT 1)
 ORDER BY r.asset_id`)
			.all(workId, chapterId, workId, chapterId, workId)
		const paint = { done: 0, running: 0, total: assets.length }
		const inspect = { done: 0, running: 0, total: 0 }
		for (const a of assets) {
			if (a.attempt === 'painting') paint.running++
			else if (
				a.candidate_id ||
				(a.current_content_json && a.status === 'drawn')
			)
				paint.done++
			if (a.supervisor_id && !a.skip) {
				inspect.total++
				if (a.attempt === 'inspecting') inspect.running++
				if (a.attempt === 'adopted') inspect.done++
			}
		}
		const drawn = assets.filter(
			(a) => a.current_content_json && a.status === 'drawn',
		)
		const face =
			drawn.find((a) => a.kind === 'cg' && a.home === chapterId) ??
			drawn.find((a) => a.kind === 'location') ??
			drawn[0]
		return {
			chapter,
			values: {
				workId,
				chapterId,
				volumeId,
				title,
				seq,
				status,
				revision,
				priorityOrder:
					r.priority_order === null ? null : Number(r.priority_order),
				published,
				playable: published,
				...(published ? { publicationId: String(r.publication_id) } : {}),
				placeholderCount: Number(r.placeholders ?? 0),
				itemIds,
				paint,
				inspect,
			},
			picture: face && {
				assetId: String(face.asset_id),
				path: String(face.file_path),
			},
		}
	})
	return {
		rows,
		total,
		nextCursor: more ? String(page[limit - 1].chapter_id) : null,
		seq: projectionSeq(project, workId),
	}
}
// 步骤跟随实际执行会话；单图任务不一定有章步骤，按进行中的绘制或监修记录展示。
export function runningAction(
	project: DomainProject,
	workId: string,
	sessionId: string,
) {
	const action = project.database
		.prepare(`SELECT CASE a.status WHEN 'painting' THEN '绘制素材' ELSE '检查画面' END AS action FROM asset_attempt a
 JOIN task_execution e USING(work_id,execution_id)
 WHERE a.work_id=? AND e.status='running' AND
 ((a.status='painting' AND a.session_id=?) OR (a.status='inspecting' AND a.supervisor_id=?))
 UNION ALL SELECT w.action FROM workflow_step_state w
 JOIN task_execution e USING(work_id,execution_id)
 WHERE w.work_id=? AND w.session_id=? AND w.status='running' AND e.status='running' AND w.action IS NOT NULL
 LIMIT 1`)
		.get(workId, sessionId, sessionId, workId, sessionId)
	return action && String(action.action)
}

/** 分章通读长卷时，这一轮已经读完的章数。 */
export function readingProgress(
	project: DomainProject,
	workId: string,
	sessionId: string,
) {
	const row = project.database
		.prepare(`SELECT count(*) AS started,
 count(*) FILTER (WHERE json_extract(c.progress_json,'$.delegateTaskId')=e.task_id) AS done,
 (SELECT count(*) FROM chapter WHERE work_id=e.work_id AND participates_in_adaptation=1) AS total
 FROM task_execution e JOIN session p ON p.session_id=e.session_id AND p.anchor_kind='import'
 JOIN session c ON c.linked_session_id=e.session_id
 WHERE e.work_id=? AND e.session_id=? AND e.status='running'`)
		.get(workId, sessionId)
	if (!row?.started) return
	const total = Number(row.total)
	return { done: Math.min(Number(row.done), total), total }
}

export function stepRows(
	project: DomainProject,
	chapter: ChapterRecord,
	plan: Pick<BoardStep, 'stepId' | 'role' | 'status'>[],
	resolve: (s: string) => string,
): BoardStep[] {
	const db = project.database
	const { workId, chapterId } = chapter
	// 同一步可并行使用多个画师会话，步骤只保存最后启动的会话。按执行和章节汇总本轮失败。
	const entries = db
		.prepare(`SELECT w.*,s.last_preview,s.status AS session_status,e.status AS execution_status,e.resume_ref AS recovery,
 CASE WHEN w.status='failed' AND w.step_id='chapter_paint' AND w.output_ref IS NULL THEN
 (${onlyPlaceholderFailures} AND i.work_id=w.work_id AND i.chapter_id=w.scope_id AND a.execution_id=w.execution_id) END AS placeholder
 FROM workflow_step_state w LEFT JOIN session s ON s.session_id=w.session_id LEFT JOIN task_execution e ON e.execution_id=w.execution_id
 WHERE w.work_id=? AND w.scope_id=?`)
		.all(workId, chapterId)
	const records = new Map(entries.map((row) => [String(row.step_id), row]))
	const gates = new Map(
		db
			.prepare(
				"SELECT step_id,status FROM workflow_gate WHERE work_id=? AND scope_id=? AND status!='superseded'",
			)
			.all(workId, chapterId)
			.map((row) => [String(row.step_id), String(row.status)]),
	)
	return plan.map((step) => {
		const r = records.get(step.stepId)
		const gate = gates.get(step.stepId)
		const state: BoardStep['status'] =
			step.status === 'disabled'
				? 'disabled'
				: gate === 'waiting'
					? 'waiting'
					: gate === 'completed'
						? 'completed'
						: r?.status === 'running' &&
								(r.session_status === 'interrupted' ||
									r.execution_status === 'interrupted')
							? 'interrupted'
							: r
								? (r.status as BoardStep['status'])
								: step.status
		const last = r?.output_ref ?? r?.last_preview
		return {
			...step,
			status: state,
			...(r
				? {
						executionId: String(r.execution_id),
						planRevision: String(r.plan_revision),
						inputRevision: Number(r.input_revision),
						...(r.session_id ? { sessionId: String(r.session_id) } : {}),
						...(r.action ? { action: resolve(String(r.action)) } : {}),
						...(last ? { lastResult: resolve(String(last)) } : {}),
						...(state === 'failed' && r.placeholder
							? { issueKind: 'placeholder' as const }
							: {}),
						...(r.recovery || r.resume_ref
							? { resumeRef: String(r.recovery ?? r.resume_ref) }
							: {}),
					}
				: {}),
		}
	})
}
