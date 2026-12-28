import type { CrewItem } from '../../contract/items'
import type { DecisionRef, ObjectRef } from '../../contract/refs'
import type { Route } from '../../contract/routes'
import { recoveryEntries, wrotePlaceholder } from '../execution'
import { type DomainProject, DomainProjectError } from '../project'

interface Row {
	work_id: string
	item_id: string
	source_kind: string
	source_id: string
	status: CrewItem['status']
	priority: number
	created_at: number
	blocking_scope: CrewItem['blockingScope']
	blocked_ids: string
	target_ref: string
	reason: string
	impact: string
	owner_route: string
	actions: string
	result_route: string | null
	superseded_by: string | null
	session_id: string | null
	chapter_id: string | null
	group_id: string | null
	failed_attempt_id: string | null
}

export function decisionRefFor(
	project: DomainProject,
	workId: string,
	proposalId: string,
): DecisionRef | undefined {
	const p = project.database
		.prepare(`SELECT item_id,gate_id,part_id,result_revision,result_ref,decision_kind,allowed_actions,candidate_ids
 FROM proposal WHERE proposal_id=? AND work_id=?`)
		.get(proposalId, workId)
	if (!p?.item_id) return
	return {
		workId,
		proposalId,
		itemId: String(p.item_id),
		...(p.gate_id ? { gateId: String(p.gate_id) } : {}),
		...(p.part_id ? { partId: String(p.part_id) } : {}),
		decisionKind: String(p.decision_kind),
		target: JSON.parse(String(p.result_ref)) as ObjectRef,
		resultRevision: Number(p.result_revision),
		allowedActions: JSON.parse(
			String(p.allowed_actions),
		) as DecisionRef['allowedActions'],
		...(p.candidate_ids
			? { orderedCandidateIds: JSON.parse(String(p.candidate_ids)) as string[] }
			: {}),
	}
}

// 投影取一张卡，清理则必须逐张判活；同一事项可有多个仍在等待的造型。
const currentProposals = `FROM proposal p JOIN work w USING(work_id)
 JOIN session s ON s.work_id=p.work_id AND s.session_id=p.session_id
 LEFT JOIN workflow_gate g ON g.gate_id=p.gate_id AND g.work_id=p.work_id
 LEFT JOIN gate_part part ON part.gate_id=g.gate_id AND part.part_id=p.part_id
 WHERE p.work_id=? AND p.status='pending' AND json_array_length(p.allowed_actions)>0
 AND (p.gate_id IS NULL OR (g.status='waiting' AND part.status='ready' AND part.proposal_id=p.proposal_id
 AND part.target_ref=p.result_ref AND part.result_revision=p.result_revision
 AND (g.step_id IN ('outline','first_chapter_visual') OR json_extract(g.input_ref,'$.revision')=CASE WHEN g.scope_kind='chapter'
 THEN (SELECT revision FROM chapter WHERE work_id=p.work_id AND chapter_id=g.scope_id)
 ELSE w.revision END)))
 AND CASE WHEN p.decision_kind='outline' THEN w.outline_revision=json_extract(p.result_ref,'$.revision')
 WHEN json_extract(p.result_ref,'$.kind')='asset' THEN
 coalesce((SELECT revision FROM asset WHERE work_id=p.work_id AND asset_id=json_extract(p.result_ref,'$.id')),
 CASE WHEN p.decision_kind='change_visual' THEN 0 END)=json_extract(p.result_ref,'$.revision')
 WHEN json_extract(p.result_ref,'$.kind')='chapter' THEN EXISTS(
 SELECT 1 FROM chapter WHERE work_id=p.work_id AND chapter_id=json_extract(p.result_ref,'$.id')
 AND revision=json_extract(p.result_ref,'$.revision') AND (p.decision_kind!='playtest' OR publication_id=part.publication_id))
 WHEN p.target_kind='work' THEN p.target_id=w.work_id AND p.target_revision=w.revision ELSE 1 END
 AND (p.decision_kind NOT IN ('choose_asset','choose_style','choose_outfit') OR EXISTS(
 SELECT 1 FROM json_each(p.candidate_ids) ids JOIN asset_candidate c ON c.candidate_id=ids.value
 WHERE c.work_id=p.work_id AND c.asset_id=json_extract(p.result_ref,'$.id') AND c.state='pending'
 AND c.target_revision=json_extract(p.result_ref,'$.revision')))`

function currentProposal(project: DomainProject, row: Row) {
	return project.database
		.prepare(`SELECT p.proposal_id,p.session_id,json_extract(p.summary_json,'$.title') title,
 (SELECT c.group_id FROM asset_candidate c WHERE c.candidate_id=json_extract(p.candidate_ids,'$[0]')) group_id
 ${currentProposals} AND p.item_id=?
 ORDER BY p.proposal_id=json_extract(?,'$.proposalId') DESC,p.rowid LIMIT 1`)
		.get(row.work_id, row.item_id, row.owner_route)
}

function mapItem(
	project: DomainProject,
	row: Row,
	recovery?: ReturnType<typeof recoveryEntries>,
): CrewItem {
	const {
		work_id: workId,
		item_id: itemId,
		source_kind: sourceKind,
		source_id: sourceId,
	} = row
	const active = row.status === 'open' && !row.superseded_by
	const pending =
		active && ['proposal', 'gate', 'asset_failure'].includes(sourceKind)
			? currentProposal(project, row)
			: undefined
	const ref = pending
		? decisionRefFor(project, workId, String(pending.proposal_id))
		: undefined
	const route = JSON.parse(row.owner_route) as Route
	const target = ref?.target ?? (JSON.parse(row.target_ref) as ObjectRef)
	let actions = JSON.parse(row.actions) as string[]
	let sessionId = pending ? String(pending.session_id) : row.session_id
	let executionId: string | undefined
	let placeholder = false
	let invalidImage = false
	let imageDeliveryUnknown: CrewItem['imageDeliveryUnknown']
	const db = project.database
	if (ref) {
		route.proposalId = ref.proposalId
		actions =
			sourceKind === 'asset_failure'
				? [...actions, ...ref.allowedActions]
				: ref.allowedActions
	} else if (active && (sourceKind === 'gate' || sourceKind === 'proposal'))
		actions = []
	if (active && (sourceKind === 'interruption' || sourceKind === 'request')) {
		const entry = (recovery ?? recoveryEntries(project, workId)).find(
			({ ref }) =>
				ref.executionId === target.id &&
				(ref.requestKey ?? ref.executionId) === sourceId,
		)
		if (!entry) actions = []
		else {
			executionId = entry.ref.executionId
			sessionId = entry.ref.sessionId ?? row.session_id
			if (entry.request) actions = entry.request.retryable ? ['retry'] : []
		}
	} else if (active && sourceKind === 'asset_failure') {
		const attempt = db
			.prepare(`SELECT a.session_id,a.execution_id,(${wrotePlaceholder}) AS wrote_placeholder,
   json_extract(s.metadata_json,'$.invalidImageAttemptId') AS invalid_image_attempt,
   r.request_key,r.execution_id AS request_execution FROM asset_attempt a
   LEFT JOIN asset s USING(work_id,asset_id)
   LEFT JOIN model_request r ON r.request_key=a.request_key AND r.target_id=a.asset_id
   AND r.state='unknown' AND r.retry_approved_at IS NULL AND r.result_ref IS NOT 'local-image-delivery'
   WHERE a.work_id=? AND a.asset_id=? AND a.item_id=? AND a.attempt_id=?
   AND coalesce(s.revision,0)=? AND (a.status IN ('failed','interrupted') OR
   (a.status='unknown' AND r.request_key IS NOT NULL))
   AND NOT EXISTS(SELECT 1 FROM asset_resolution r WHERE r.failed_attempt_id=a.attempt_id)`)
			.get(workId, target.id, itemId, row.failed_attempt_id, target.revision)
		if (!attempt) actions = []
		else {
			if (attempt.request_key) {
				imageDeliveryUnknown = {
					requestKey: String(attempt.request_key),
					executionId: String(attempt.request_execution),
				}
				actions = actions.filter(
					(a) => a !== 'rephrase' && a !== 'change_visual',
				)
			}
			placeholder =
				row.blocking_scope === 'none' && Boolean(attempt.wrote_placeholder)
			invalidImage =
				placeholder && attempt.invalid_image_attempt === row.failed_attempt_id
			if (!ref) {
				executionId = String(attempt.execution_id)
				if (attempt.session_id) sessionId = String(attempt.session_id)
			}
		}
	} else if (
		active &&
		(sourceKind === 'placeholder' || sourceKind === 'missing')
	) {
		const asset = project.store.getAsset(workId, target.id)
		if ((asset?.revision ?? 0) !== target.revision) actions = []
	} else if (active && sourceKind === 'review_recovery') {
		if (
			!db
				.prepare(
					'SELECT 1 FROM chapter WHERE work_id=? AND chapter_id=? AND participates_in_adaptation=1',
				)
				.get(workId, target.id)
		)
			actions = []
	} else if (
		active &&
		['rewrite', 'custom-mark', 'candidates'].includes(sourceKind) &&
		!db
			.prepare(
				'SELECT 1 FROM pending_action WHERE work_id=? AND pending_id=? AND kind=?',
			)
			.get(workId, sourceId, sourceKind)
	)
		actions = []
	if (active && executionId && !sessionId) {
		const step = db
			.prepare(`SELECT session_id FROM workflow_step_state WHERE work_id=? AND execution_id=?
    AND status IN ('failed','interrupted') AND session_id IS NOT NULL GROUP BY execution_id HAVING count(DISTINCT session_id)=1`)
			.get(workId, executionId)
		if (step) sessionId = String(step.session_id)
	}
	if (active && sessionId) {
		const session = project.store.getSession(sessionId)
		if (session?.workId === workId) {
			route.sessionId = sessionId
			route.role = session.role
			if (executionId) {
				const card = db
					.prepare(`SELECT json_extract(content_json,'$.card.cardId') id FROM session_entry
      WHERE session_id=? AND kind='card' AND coalesce(json_extract(content_json,'$.card.error.execution.executionId'),execution_id)=?
      AND (json_extract(content_json,'$.card.status')='error' OR json_extract(content_json,'$.card.error') IS NOT NULL)
      ORDER BY seq DESC LIMIT 1`)
					.get(sessionId, executionId)
				if (card?.id) route.cardId = String(card.id)
			}
		} else {
			sessionId = null
			delete route.sessionId
		}
	}
	if (active && !sessionId && sourceKind === 'review_recovery') actions = []
	const status =
		row.status === 'open' && (!active || !actions.length)
			? 'superseded'
			: row.status
	const groupId = pending?.group_id ? String(pending.group_id) : row.group_id
	return {
		workId,
		itemId,
		sourceKind,
		sourceId,
		status,
		priority: row.priority,
		createdAt: row.created_at,
		blockingScope: row.blocking_scope,
		blockedIds: JSON.parse(row.blocked_ids) as string[],
		target,
		reason:
			pending?.title && sourceKind === 'gate'
				? String(pending.title)
				: row.reason,
		impact: row.impact,
		...(placeholder && { issueKind: 'placeholder' as const }),
		...(invalidImage && { invalidImage }),
		...(imageDeliveryUnknown && { imageDeliveryUnknown }),
		ownerRoute: route,
		actions: status === 'superseded' ? [] : actions,
		...(sourceKind === 'gate' ? { gateId: sourceId } : {}),
		...(sessionId ? { sessionId } : {}),
		...(row.chapter_id ? { chapterId: row.chapter_id } : {}),
		...(groupId ? { groupId } : {}),
		...(row.failed_attempt_id
			? { failedAttemptId: row.failed_attempt_id }
			: {}),
		...(ref
			? { proposalId: ref.proposalId, partId: ref.partId, decisionRef: ref }
			: {}),
		...(row.result_route
			? { resultRoute: JSON.parse(row.result_route) as Route }
			: {}),
		...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
	}
}

export function readItem(
	project: DomainProject,
	workId: string,
	itemId: string,
) {
	const row = project.database
		.prepare('SELECT * FROM crew_item WHERE work_id=? AND item_id=?')
		.get(workId, itemId) as unknown as Row | undefined
	if (!row) throw new DomainProjectError('not_found', '找不到本作品的事项。')
	return mapItem(project, row)
}
export function itemSequence(project: DomainProject, workId: string) {
	return Number(
		project.database
			.prepare('SELECT items_seq FROM work WHERE work_id=?')
			.get(workId)?.items_seq ?? 0,
	)
}
// 先核实来源，再按章节、会话和游标切页；旧工程的残留索引不计入徽标，也不改写历史。
export function openItems(project: DomainProject, workId: string) {
	const rows = project.database
		.prepare(
			"SELECT * FROM crew_item WHERE work_id=? AND status='open' ORDER BY priority DESC,created_at,rowid",
		)
		.all(workId) as unknown as Row[]
	const recovery = rows.some(
		(r) => r.source_kind === 'request' || r.source_kind === 'interruption',
	)
		? recoveryEntries(project, workId)
		: undefined
	// 同一张图只列一个待办，但按请求键核对时原请求仍然有效。
	let represented: Set<string> | undefined
	const items = rows.map((r) => {
		const item = mapItem(project, r, recovery)
		if (item.status === 'open' && item.imageDeliveryUnknown) {
			represented ??= new Set<string>()
			represented.add(item.imageDeliveryUnknown.requestKey)
		}
		return item
	})
	return items.filter(
		(i) =>
			i.status === 'open' &&
			!(i.sourceKind === 'request' && represented?.has(i.sourceId)),
	)
}
export function itemDelta(
	project: DomainProject,
	workId: string,
	after: number,
) {
	const rows = project.database
		.prepare(
			'SELECT item_id FROM crew_item WHERE work_id=? AND seq>? ORDER BY seq',
		)
		.all(workId, after)
	const actionable = new Set(openItemIds(project, workId))
	const ids = (open: boolean) =>
		rows
			.filter((r) => actionable.has(String(r.item_id)) === open)
			.map((r) => String(r.item_id))
	return {
		workId,
		seq: itemSequence(project, workId),
		actionableCount: actionable.size,
		changedIds: ids(true),
		removedIds: ids(false),
	}
}
export function listItems(
	project: DomainProject,
	input: {
		workId: string
		status?: CrewItem['status']
		chapterId?: string
		sessionId?: string
		cursor?: string
		limit?: number
	},
) {
	const { workId, status = 'open', chapterId, sessionId } = input
	const start = Number(input.cursor ?? 0)
	if (!Number.isSafeInteger(start) || start < 0)
		throw new DomainProjectError('invalid_document', '事项分页位置无效。')
	const active = openItems(project, workId)
	const rows =
		status === 'open'
			? active
			: (
					project.database
						.prepare(
							'SELECT * FROM crew_item WHERE work_id=? AND status=? ORDER BY priority DESC,created_at,rowid',
						)
						.all(workId, status) as unknown as Row[]
				).map((r) => mapItem(project, r))
	const matches = rows.filter(
		(i) =>
			(!chapterId || chapterId === i.chapterId) &&
			(!sessionId || sessionId === i.sessionId),
	)
	const items = matches.slice(
		start,
		input.limit === undefined ? undefined : start + input.limit,
	)
	const next = start + items.length
	return {
		items,
		actionableCount: active.length,
		nextCursor: next < matches.length ? String(next) : null,
		seq: itemSequence(project, workId),
	}
}

export function expireStalePendingProposals(
	project: DomainProject,
	workId: string,
) {
	const db = project.database
	// 直聊编辑原文、编剧改稿都先落盘，回合收尾时才换绑卡片。中间的版本差不能作废提案。
	const stale = db
		.prepare(`SELECT proposal_id,session_id FROM proposal p
		WHERE work_id=? AND status='pending' AND (
			NOT EXISTS (SELECT 1 FROM crew_item i WHERE i.work_id=p.work_id AND i.item_id=p.item_id
				AND i.status='open' AND i.superseded_by IS NULL)
			OR (p.proposal_id NOT IN (SELECT p.proposal_id ${currentProposals})
				AND NOT ((p.decision_kind IN ('outline','screen_illustrations')
					OR (p.decision_kind='execute_batch' AND json_extract(p.summary_json,'$.payload.requestedByRole') IS 'reviewer'))
					AND EXISTS (SELECT 1 FROM task_execution e WHERE e.work_id=p.work_id AND e.status='running'))
				AND NOT EXISTS (SELECT 1 FROM json_each(p.summary_json,'$.payload.suggestionIds') id
					JOIN pending_action a ON a.pending_id=id.value WHERE a.work_id=p.work_id AND a.kind='custom-mark'))
		)`)
		.all(workId, workId)
	if (!stale.length) return []
	const ids = stale.map((row) => String(row.proposal_id))
	project.store.runInTransaction(() => {
		db.prepare(`UPDATE proposal SET status='expired',resolved_at=?
			WHERE proposal_id IN (SELECT value FROM json_each(?))`).run(
			Date.now(),
			JSON.stringify(ids),
		)
		for (const sessionId of new Set(
			stale.map((row) => String(row.session_id)),
		)) {
			if (
				project.store.getSession(sessionId)?.status === 'waiting_confirm' &&
				!project.store.listProposals(workId, { sessionId, status: 'pending' })
					.length
			)
				project.store.updateSessionStatus(sessionId, 'idle')
		}
	})
	return ids
}

export function openItemIds(project: DomainProject, workId: string) {
	return openItems(project, workId).map((i) => i.itemId)
}

export function upsertItem(project: DomainProject, item: CrewItem) {
	const {
		workId,
		itemId,
		sourceKind,
		sourceId,
		status,
		priority,
		blockingScope,
		blockedIds,
		target,
		ownerRoute,
		createdAt,
		reason,
		impact,
		actions,
	} = item
	project.database
		.prepare(`INSERT INTO crew_item(work_id,item_id,source_kind,source_id,status,priority,blocking_scope,blocked_ids,target_ref,owner_route,created_at,reason,impact,actions,session_id,chapter_id,group_id,failed_attempt_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(work_id,source_kind,source_id) DO UPDATE SET
 status=excluded.status,reason=excluded.reason,impact=excluded.impact,actions=excluded.actions,blocking_scope=excluded.blocking_scope,blocked_ids=excluded.blocked_ids,
 target_ref=excluded.target_ref,owner_route=excluded.owner_route,group_id=excluded.group_id,session_id=excluded.session_id,chapter_id=excluded.chapter_id,failed_attempt_id=excluded.failed_attempt_id`)
		.run(
			workId,
			itemId,
			sourceKind,
			sourceId,
			status,
			priority,
			blockingScope,
			JSON.stringify(blockedIds),
			JSON.stringify(target),
			JSON.stringify(ownerRoute),
			createdAt,
			reason,
			impact,
			JSON.stringify(actions),
			item.sessionId ?? null,
			item.chapterId ?? null,
			item.groupId ?? null,
			item.failedAttemptId ?? null,
		)
}
export function finishItem(
	project: DomainProject,
	workId: string,
	itemId: string,
	status: CrewItem['status'],
	resultRoute?: Route,
) {
	project.database
		.prepare(
			'UPDATE crew_item SET status=?,result_route=? WHERE work_id=? AND item_id=?',
		)
		.run(
			status,
			resultRoute ? JSON.stringify(resultRoute) : null,
			workId,
			itemId,
		)
}
