import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { ContentRef } from '../../contract'
import {
	assetResourceLockKey,
	type DomainProject,
	privateSample,
} from '../project'
import { DomainAssetError } from './webp'

const activeCandidateGroup = new AsyncLocalStorage<{
	projectRoot: string
	workId: string
	groupId: string
}>()

/** Art tools running inside a batch record their candidates in that dispatch's group. */
export function withAssetCandidateGroup<T>(
	project: DomainProject,
	workId: string,
	groupId: string,
	apply: () => Promise<T>,
): Promise<T> {
	return activeCandidateGroup.run(
		{ projectRoot: project.root, workId, groupId },
		apply,
	)
}

export function getActiveAssetCandidateGroup(
	project: DomainProject,
	workId: string,
): string | undefined {
	const group = activeCandidateGroup.getStore()
	return group?.projectRoot === project.root && group.workId === workId
		? group.groupId
		: undefined
}

export type AssetCandidateState = 'pending' | 'adopted' | 'rejected'
type TargetDecision = 'pending' | 'adopted' | 'abandoned'

export interface AssetCandidate {
	candidateId: string
	workId: string
	groupId: string
	assetId: string
	filePath: string
	targetRevision: number
	baseAssetId: string | null
	styleRef: ContentRef | null
	baseRef: ContentRef | null
	sessionId: string | null
	promptSummary: string | null
	inspectionSummary: string | null
	state: AssetCandidateState
	createdAt: number
}

export interface AssetCandidateGroup {
	groupId: string
	workId: string
	state: 'pending' | 'closed'
	targets: Array<{
		assetId: string
		decision: TargetDecision
		candidates: AssetCandidate[]
	}>
}

// 每张样片配图有自己的候选组。采用之前整组只属于样片；空的正式组仍可接收新候选。
const formalTarget = `NOT EXISTS (SELECT 1 FROM asset_candidate s
	WHERE s.work_id=t.work_id AND s.group_id=t.group_id AND s.asset_id=t.asset_id AND ${privateSample})`

export function candidateGroupPage(
	project: DomainProject,
	workId: string,
	assetId: string,
	cursor: string,
	limit: number,
) {
	return project.database
		.prepare(`SELECT group_id FROM asset_candidate_target t
		WHERE work_id=? AND asset_id=? AND group_id>? AND ${formalTarget} ORDER BY group_id LIMIT ?`)
		.all(workId, assetId, cursor, limit)
}

const candidateFields = `
	candidate_id AS candidateId, work_id AS workId, group_id AS groupId,
	asset_id AS assetId, file_path AS filePath, target_revision AS targetRevision, base_asset_id AS baseAssetId, style_ref_json AS styleRef,
	base_ref_json AS baseRef, session_id AS sessionId,
	prompt_summary AS promptSummary, inspection_summary AS inspectionSummary,
	state, created_at AS createdAt`

type CandidateRow = Omit<AssetCandidate, 'styleRef' | 'baseRef'> & {
	styleRef: string | null
	baseRef: string | null
}

function fromRow(row: CandidateRow): AssetCandidate {
	return {
		...row,
		styleRef:
			row.styleRef === null ? null : (JSON.parse(row.styleRef) as ContentRef),
		baseRef:
			row.baseRef === null ? null : (JSON.parse(row.baseRef) as ContentRef),
	}
}

export function candidatePage(
	project: DomainProject,
	input: {
		workId: string
		assetId: string
		groupId: string
		limit?: number
		cursor?: string
	},
) {
	const { workId, assetId, groupId, cursor, limit = 20 } = input
	requireCandidateTarget(project, workId, groupId, assetId)
	const from = cursor ? getAssetCandidate(project, cursor) : undefined
	if (
		cursor &&
		(!from ||
			from.workId !== workId ||
			from.assetId !== assetId ||
			from.groupId !== groupId)
	)
		throw new DomainAssetError(
			'candidate_not_found',
			'候选翻页位置不属于这张图。',
			cursor,
		)
	const rows = project.database
		.prepare(`SELECT ${candidateFields} FROM asset_candidate c WHERE work_id=? AND asset_id=? AND group_id=?
 AND NOT ${privateSample} AND (created_at,candidate_id)>(?,?) ORDER BY created_at,candidate_id LIMIT ?`)
		.all(
			workId,
			assetId,
			groupId,
			from?.createdAt ?? -1,
			cursor ?? '',
			limit + 1,
		) as unknown as CandidateRow[]
	const more = rows.length > limit
	if (more) rows.pop()
	return {
		candidates: rows.map(fromRow),
		nextCursor: more ? rows[limit - 1].candidateId : null,
	}
}

export function candidateNumbers(
	project: DomainProject,
	workId: string,
	assetId: string,
): Map<string, number> {
	const rows = project.database
		.prepare(
			`SELECT candidate_id AS candidateId FROM asset_candidate WHERE work_id=? AND asset_id=? AND NOT ${privateSample} ORDER BY created_at,candidate_id`,
		)
		.all(workId, assetId) as Array<{ candidateId: string }>
	return new Map(rows.map((row, index) => [row.candidateId, index + 1]))
}
export function createAssetCandidateGroup(
	project: DomainProject,
	workId: string,
	assetIds: readonly string[],
): string {
	const groupId = randomUUID()
	project.store.runInTransaction(() => {
		project.database
			.prepare(
				'INSERT INTO asset_candidate_group (work_id, group_id, created_at) VALUES (?, ?, ?)',
			)
			.run(workId, groupId, Date.now())
		const insert = project.database.prepare(
			'INSERT INTO asset_candidate_target (work_id, group_id, asset_id) VALUES (?, ?, ?)',
		)
		for (const assetId of assetIds) insert.run(workId, groupId, assetId)
	})
	return groupId
}

export function getAssetCandidate(
	project: DomainProject,
	candidateId: string,
	owner: 'formal' | 'sample' = 'formal',
): AssetCandidate | undefined {
	const row = project.database
		.prepare(
			`SELECT ${candidateFields} FROM asset_candidate WHERE candidate_id = ? AND ${owner === 'formal' ? 'NOT' : ''} ${privateSample}`,
		)
		.get(candidateId) as CandidateRow | undefined
	return row && fromRow(row)
}

export function listAssetCandidates(
	project: DomainProject,
	workId: string,
	assetId: string,
): AssetCandidate[] {
	return (
		project.database
			.prepare(
				`SELECT ${candidateFields} FROM asset_candidate WHERE work_id = ? AND asset_id = ?
		 AND NOT ${privateSample}
		 ORDER BY created_at, rowid`,
			)
			.all(workId, assetId) as unknown as CandidateRow[]
	).map(fromRow)
}

export function getAssetCandidateGroup(
	project: DomainProject,
	workId: string,
	groupId: string,
): AssetCandidateGroup {
	const targets = project.database
		.prepare(
			`SELECT asset_id AS assetId, decision FROM asset_candidate_target t WHERE work_id = ? AND group_id = ? AND ${formalTarget} ORDER BY rowid`,
		)
		.all(workId, groupId) as Array<{
		assetId: string
		decision: TargetDecision
	}>
	if (targets.length === 0) {
		throw new DomainAssetError(
			'asset_not_found',
			'找不到此作品的候选组',
			groupId,
		)
	}
	const candidates = (
		project.database
			.prepare(
				`SELECT ${candidateFields} FROM asset_candidate WHERE work_id = ? AND group_id = ? AND NOT ${privateSample}
		 ORDER BY created_at, rowid`,
			)
			.all(workId, groupId) as unknown as CandidateRow[]
	).map(fromRow)
	return {
		groupId,
		workId,
		state: targets.some((target) => target.decision === 'pending')
			? 'pending'
			: 'closed',
		targets: targets.map((target) => ({
			...target,
			candidates: candidates.filter(
				(candidate) => candidate.assetId === target.assetId,
			),
		})),
	}
}

function requireCandidateTarget(
	project: DomainProject,
	workId: string,
	groupId: string,
	assetId: string,
	owner: 'formal' | 'sample' = 'formal',
	pending = false,
): void {
	const target = project.database
		.prepare(
			`SELECT decision FROM asset_candidate_target t WHERE work_id = ? AND group_id = ? AND asset_id = ? AND ${owner === 'sample' ? 'NOT' : ''} (${formalTarget})`,
		)
		.get(workId, groupId, assetId)
	if (pending && target?.decision !== 'pending') {
		throw new DomainAssetError(
			'candidate_closed',
			'候选目标不存在或已处理',
			assetId,
		)
	}
	if (!target) {
		throw new DomainAssetError('candidate_not_found', '候选目标不存在', assetId)
	}
}

export function insertAssetCandidate(
	project: DomainProject,
	candidate: AssetCandidate,
): void {
	requireCandidateTarget(
		project,
		candidate.workId,
		candidate.groupId,
		candidate.assetId,
		'formal',
		true,
	)
	project.database
		.prepare(
			`INSERT INTO asset_candidate
		 (candidate_id, work_id, group_id, asset_id, file_path, target_revision, base_asset_id, style_ref_json, base_ref_json,
		  session_id, prompt_summary, inspection_summary, state, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			candidate.candidateId,
			candidate.workId,
			candidate.groupId,
			candidate.assetId,
			candidate.filePath,
			candidate.targetRevision,
			candidate.baseAssetId,
			candidate.styleRef && JSON.stringify(candidate.styleRef),
			candidate.baseRef && JSON.stringify(candidate.baseRef),
			candidate.sessionId,
			candidate.promptSummary,
			candidate.inspectionSummary,
			candidate.state,
			candidate.createdAt,
		)
}

export function decideAssetCandidateTarget(
	project: DomainProject,
	workId: string,
	groupId: string,
	assetId: string,
	decision: 'adopted' | 'abandoned',
	candidateId?: string,
	owner: 'formal' | 'sample' = 'formal',
): void {
	requireCandidateTarget(
		project,
		workId,
		groupId,
		assetId,
		owner,
		decision === 'abandoned',
	)
	project.database
		.prepare(
			'UPDATE asset_candidate_target SET decision = ? WHERE work_id = ? AND group_id = ? AND asset_id = ?',
		)
		.run(decision, workId, groupId, assetId)
	// 改采用历史候选时，之前采用的那张回到“未采用”，文件和原因都保留。
	if (candidateId)
		project.database
			.prepare(
				`UPDATE asset_candidate SET state = 'rejected' WHERE work_id = ? AND asset_id = ? AND state = 'adopted' AND candidate_id <> ?`,
			)
			.run(workId, assetId, candidateId)
	project.database
		.prepare(
			`UPDATE asset_candidate SET state = CASE WHEN candidate_id = ? THEN 'adopted' ELSE 'rejected' END
		 WHERE work_id = ? AND group_id = ? AND asset_id = ? AND (state = 'pending' OR candidate_id=?)`,
		)
		.run(candidateId ?? null, workId, groupId, assetId, candidateId ?? null)
}

export function rejectAssetCandidate(
	project: DomainProject,
	candidateId: string,
	feedback: string,
): boolean {
	return (
		project.database
			.prepare(
				`UPDATE asset_candidate SET state = 'rejected', inspection_summary = ?
		 WHERE candidate_id = ? AND state = 'pending' AND NOT ${privateSample}`,
			)
			.run(feedback, candidateId).changes > 0
	)
}

/** 在素材写锁内调用。监修工具和制作流程都可能收到同一次结论，只登记首次生效的退回。 */
export function rejectInspectedCandidate(
	project: DomainProject,
	candidate: AssetCandidate,
	feedback: string,
	metadata?: Record<string, unknown>,
) {
	return project.store.runInTransaction(() => {
		const latest = project.store.getAsset(candidate.workId, candidate.assetId)
		if (
			latest?.revision !== candidate.targetRevision ||
			!rejectAssetCandidate(project, candidate.candidateId, feedback)
		)
			return false
		project.store.upsertAsset({
			...latest,
			metadata: {
				...latest.metadata,
				...metadata,
				inspectionSummary: feedback,
			},
		})
		return true
	})
}

const FLAGGED = '监修未通过：'
export function isFlagged({ inspectionSummary }: AssetCandidate) {
	return inspectionSummary?.startsWith(FLAGGED) ?? false
}

/** 监修没有通过或没有给出结论的说明，创作者仍可选用。 */
export const flaggedInspection = (reason: string) => FLAGGED + reason

/** 监修退满次数后，把退回过的候选连同意见交给创作者选；创作者自己放弃的不再拿出来。 */
export function offerRejectedCandidates(
	project: DomainProject,
	workId: string,
	assetId: string,
): boolean {
	return (
		project.database
			.prepare(
				`UPDATE asset_candidate AS c SET state = 'pending', inspection_summary = ? || inspection_summary
		 WHERE work_id = ? AND asset_id = ? AND state = 'rejected'
		 AND target_revision = (SELECT revision FROM asset WHERE work_id = c.work_id AND asset_id = c.asset_id)
		 AND inspection_summary IS NOT NULL AND inspection_summary NOT LIKE '用户放弃%'
		 AND EXISTS (SELECT 1 FROM asset_candidate_target t WHERE t.work_id = c.work_id AND t.group_id = c.group_id AND t.asset_id = c.asset_id AND t.decision = 'pending')`,
			)
			.run(FLAGGED, workId, assetId).changes > 0
	)
}

// 用户放弃单张候选：只改这一张的状态和原因，文件、同组其他候选和目标决定都不动。
export function rejectCandidateByUser(
	project: DomainProject,
	input: {
		workId: string
		assetId: string
		candidateId: string
		reason?: string
	},
): AssetCandidate {
	const candidate = getAssetCandidate(project, input.candidateId)
	if (
		!candidate ||
		candidate.workId !== input.workId ||
		candidate.assetId !== input.assetId
	)
		throw new DomainAssetError(
			'candidate_not_found',
			'找不到该资产的候选图',
			input.candidateId,
		)
	if (candidate.state === 'adopted')
		throw new DomainAssetError(
			'candidate_closed',
			'这张是当前采用的图，请先采用其他候选',
			input.candidateId,
		)
	const reason = input.reason?.trim()
	const summary = reason ? `用户放弃：${reason}` : '用户放弃'
	project.database
		.prepare(
			`UPDATE asset_candidate SET state = 'rejected', inspection_summary = ? WHERE candidate_id = ?`,
		)
		.run(summary, input.candidateId)
	return { ...candidate, state: 'rejected', inspectionSummary: summary }
}

export function abandonAssetCandidateTarget(
	project: DomainProject,
	workId: string,
	groupId: string,
	assetId: string,
): Promise<AssetCandidateGroup> {
	return project.locks.withLock(
		assetResourceLockKey(workId, assetId),
		async () => {
			project.store.runInTransaction(() =>
				decideAssetCandidateTarget(
					project,
					workId,
					groupId,
					assetId,
					'abandoned',
				),
			)
			return getAssetCandidateGroup(project, workId, groupId)
		},
	)
}
