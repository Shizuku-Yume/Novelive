import type { ChapterRef } from '@novelive/format/model'
import type { ReworkPreview } from '../../contract/rework'
import type { DomainProject } from '../../domain/project'
import { digest, stillCurrent } from '../../domain/rework'

// 回执里的提案是冻结前的快照；只认制片端实际建好、现在仍可执行的本章批次。
export function pendingReviewBatch(
	project: DomainProject,
	sessionId: string,
	chapterId: string,
	proposalId: string,
) {
	const row = project.database
		.prepare(`SELECT b.preview FROM proposal p JOIN rework_batch b USING(work_id,proposal_id)
			JOIN session s ON s.work_id=p.work_id AND s.session_id=?
			WHERE p.proposal_id=? AND p.status='pending' AND p.decision_kind='execute_batch'
			AND p.target_kind='chapter' AND p.target_id=? AND p.action_kind=b.kind
			AND b.kind IN ('restage_chapter','redraw_chapter_assets')
			AND json_extract(p.summary_json,'$.payload.sourceSessionId')=s.session_id
			AND json_extract(p.summary_json,'$.payload.batchId')=b.batch_id
			AND p.target_revision=(SELECT revision FROM chapter WHERE work_id=p.work_id AND chapter_id=p.target_id)
			AND (SELECT count(*) FROM rework_target WHERE batch_id=b.batch_id AND status='proposed')
				=json_array_length(b.preview,'$.frozenTargets')`)
		.get(sessionId, proposalId, chapterId)
	if (!row) return false
	const plan = JSON.parse(String(row.preview)) as ReworkPreview
	return (
		plan.frozenTargets.length > 0 &&
		plan.frozenTargets.every(
			(t) =>
				t.inputRef.chapterId === chapterId && stillCurrent(project, plan, t),
		)
	)
}

// 只比较冻结清单中的正式内容。候选、排队、状态或元数据变化都不是交付。
export function reviewAssetChanged(
	project: DomainProject,
	{ workId, chapterId }: ChapterRef,
	proposalIds: string[],
) {
	return project.database
		.prepare(`SELECT 1 FROM rework_batch b JOIN rework_target t USING(work_id,batch_id)
			JOIN asset a ON a.work_id=t.work_id AND a.asset_id=t.target_id
			WHERE b.work_id=? AND b.kind='redraw_chapter_assets'
			AND b.proposal_id IN (SELECT value FROM json_each(?))
			AND json_extract(t.input_ref,'$.chapterId')=?
			AND a.current_content_json IS NOT NULL
			AND json_extract(a.current_content_json,'$.contentId') IS NOT
				json_extract(t.input_ref,'$.upstreamResultRefs[0].contentId') LIMIT 1`)
		.get(workId, JSON.stringify(proposalIds), chapterId)
}

export function rebaseReviewBatches(
	project: DomainProject,
	ids: Set<string>,
	{ workId, chapterId }: ChapterRef,
	previous: number,
	revision: number,
) {
	const db = project.database
	project.store.runInTransaction(() => {
		const rows = db
			.prepare(`SELECT b.batch_id,b.proposal_id,b.preview FROM rework_batch b
				JOIN proposal p USING(work_id,proposal_id)
				WHERE p.work_id=? AND p.target_kind='chapter' AND p.target_id=?
				AND p.status='pending' AND p.target_revision=?
				AND p.proposal_id IN (SELECT value FROM json_each(?))`)
			.all(workId, chapterId, previous, JSON.stringify([...ids]))
		for (const row of rows) {
			const { previewRef: _, ...plan } = JSON.parse(
				String(row.preview),
			) as ReworkPreview
			// 不重算素材、画风或上游依据，只推进该轮编剧交付的章节版本。
			for (const target of plan.frozenTargets)
				target.inputRef.inputChapterRevision = revision
			db.prepare(`UPDATE proposal SET target_revision=?,result_revision=?,
				result_ref=json_set(result_ref,'$.revision',?),
				summary_json=json_set(summary_json,'$.payload.frozenTargets',json(?))
				WHERE proposal_id=?`).run(
				revision,
				revision,
				revision,
				JSON.stringify(plan.frozenTargets),
				row.proposal_id,
			)
			db.prepare(`UPDATE crew_item SET target_ref=json_set(target_ref,'$.revision',?)
				WHERE work_id=? AND source_kind='proposal' AND source_id=?`).run(
				revision,
				workId,
				row.proposal_id,
			)
			db.prepare('UPDATE rework_batch SET preview=? WHERE batch_id=?').run(
				JSON.stringify({ ...plan, previewRef: digest(plan) }),
				row.batch_id,
			)
			db.prepare(`UPDATE rework_target SET input_ref=json_set(input_ref,'$.inputChapterRevision',?)
				WHERE batch_id=? AND status='proposed'`).run(revision, row.batch_id)
		}
	})
}
