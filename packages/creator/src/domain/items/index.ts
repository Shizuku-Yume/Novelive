import type { CrewItem } from '../../contract/items'
import type { DecisionRef, ObjectRef } from '../../contract/refs'
import type { Route } from '../../contract/routes'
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

function mapItem(project: DomainProject, row: Row): CrewItem {
	const {
		work_id: workId,
		item_id: itemId,
		source_kind: sourceKind,
		source_id: sourceId,
	} = row
	const pending = project.database
		.prepare(
			`SELECT proposal_id FROM proposal WHERE work_id=? AND item_id=? AND status='pending' ORDER BY rowid LIMIT 1`,
		)
		.get(workId, itemId)
	const ref = pending
		? decisionRefFor(project, workId, String(pending.proposal_id))
		: undefined
	const ownerRoute = JSON.parse(row.owner_route) as Route
	const route = ref ? { ...ownerRoute, proposalId: ref.proposalId } : ownerRoute
	return {
		workId,
		itemId,
		sourceKind,
		sourceId,
		status: row.status,
		priority: row.priority,
		createdAt: row.created_at,
		blockingScope: row.blocking_scope,
		blockedIds: JSON.parse(row.blocked_ids) as string[],
		target: ref?.target ?? (JSON.parse(row.target_ref) as ObjectRef),
		reason: row.reason,
		impact: row.impact,
		ownerRoute: route,
		actions:
			sourceKind === 'asset_failure'
				? [...JSON.parse(row.actions), ...(ref?.allowedActions ?? [])]
				: (ref?.allowedActions ?? (JSON.parse(row.actions) as string[])),
		...(sourceKind === 'gate' ? { gateId: sourceId } : {}),
		...(row.session_id ? { sessionId: row.session_id } : {}),
		...(row.chapter_id ? { chapterId: row.chapter_id } : {}),
		...(row.group_id ? { groupId: row.group_id } : {}),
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
function count(project: DomainProject, workId: string) {
	return Number(
		project.database
			.prepare(
				"SELECT count(*) AS total FROM crew_item WHERE work_id=? AND status='open'",
			)
			.get(workId)?.total,
	)
}
export function itemDelta(
	project: DomainProject,
	workId: string,
	after: number,
) {
	const rows = project.database
		.prepare(
			'SELECT item_id,status FROM crew_item WHERE work_id=? AND seq>? ORDER BY seq',
		)
		.all(workId, after)
	const ids = (open: boolean) =>
		rows
			.filter((r) => (r.status === 'open') === open)
			.map((r) => String(r.item_id))
	return {
		workId,
		seq: itemSequence(project, workId),
		actionableCount: count(project, workId),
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
	const rows = project.database
		.prepare(
			`SELECT * FROM crew_item WHERE work_id=? AND status=? AND (? IS NULL OR chapter_id=?) AND (? IS NULL OR session_id=?) ORDER BY priority DESC,created_at,rowid LIMIT ? OFFSET ?`,
		)
		.all(
			workId,
			status,
			chapterId ?? null,
			chapterId ?? null,
			sessionId ?? null,
			sessionId ?? null,
			input.limit ? input.limit + 1 : -1,
			start,
		) as unknown as Row[]
	const more = input.limit !== undefined && rows.length > input.limit
	if (more) rows.pop()
	return {
		items: rows.map((r) => mapItem(project, r)),
		actionableCount: count(project, workId),
		nextCursor: more ? String(start + rows.length) : null,
		seq: itemSequence(project, workId),
	}
}
export function openItemIds(project: DomainProject, workId: string) {
	return project.database
		.prepare(
			"SELECT item_id FROM crew_item WHERE work_id=? AND status='open' ORDER BY priority DESC,created_at,rowid",
		)
		.all(workId)
		.map((r) => String(r.item_id))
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
