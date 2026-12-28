import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type {
	AttemptStatus,
	FailureBinding,
	ResolutionChoice,
} from '../../../contract/assets'
import type { ContentRef, InputRef } from '../../../contract/refs'
import {
	ExecutionStore,
	imageDeliveryCheckpoint,
	interruptedImageExecution,
	type ProductionDemand,
	productionDemand,
	requestTask,
	unverifiedImageRequests,
} from '../../execution'
import { finishItem, upsertItem } from '../../items'
import {
	type AnchorKind,
	type AssetRecord,
	type DomainProject,
	DomainProjectError,
} from '../../project'
import { isChildSession, isManualSession } from '../../sessions'
import { primaryStyle } from '../style'
import {
	activeAssetPath,
	inspectionTarget,
	type PendingTarget,
} from '../targets'

export type FrozenInput = InputRef & {
	sourceCandidateId?: string
	referenceIds?: string[]
	description: string
	target?: PendingTarget
	sceneId?: string
	usage: string
	planRevision: string
	publicationId?: string
	contentRef?: ContentRef
	skipInspection?: boolean
}
type Attempt = {
	attemptId: string
	taskId: string
	executionId: string
	workId: string
	assetId: string
	itemId: string
	sessionId: string | null
	chapterId: string | null
	status: AttemptStatus
	groupId: string | null
	candidateId: string | null
	error: string | null
	instruction: string | null
	requestKey: string | null
	providerRef: string | null
	input: FrozenInput
}
type NewAttempt = Pick<Attempt, 'workId' | 'assetId' | 'input'> &
	Partial<
		Pick<
			Attempt,
			| 'attemptId'
			| 'taskId'
			| 'executionId'
			| 'sessionId'
			| 'itemId'
			| 'groupId'
			| 'candidateId'
			| 'instruction'
			| 'requestKey'
		>
	>
const controllers = new Map<string, AbortController>()
const active = new AsyncLocalStorage<{ root: string; attempt: Attempt }>()
export function currentAttempt(
	project: DomainProject,
	workId: string,
	assetId: string,
) {
	const current = active.getStore()
	return current?.root === project.root &&
		current.attempt.workId === workId &&
		current.attempt.assetId === assetId
		? current.attempt
		: undefined
}
export async function duringAttempt<T>(
	project: DomainProject,
	attempt: Attempt,
	controller: AbortController,
	run: () => Promise<T>,
) {
	controllers.set(attempt.attemptId, controller)
	try {
		return await active.run({ root: project.root, attempt }, run)
	} finally {
		controllers.delete(attempt.attemptId)
	}
}
export function getAttempt(
	project: DomainProject,
	workId: string,
	id: string,
): Attempt {
	const row = project.database
		.prepare(`SELECT attempt_id attemptId,task_id taskId,execution_id executionId,work_id workId,asset_id assetId,item_id itemId,session_id sessionId,chapter_id chapterId,
 status,batch_id groupId,candidate_id candidateId,error_ref error,instruction,request_key requestKey,provider_ref providerRef,input_ref input FROM asset_attempt WHERE work_id=? AND attempt_id=?`)
		.get(workId, id)
	if (!row) throw new DomainProjectError('not_found', '这次绘制不属于本作品。')
	return { ...row, input: JSON.parse(String(row.input)) } as Attempt
}
export function attemptForTask(
	project: DomainProject,
	workId: string,
	taskId: string,
) {
	const id = project.database
		.prepare(
			'SELECT attempt_id FROM asset_attempt WHERE work_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1',
		)
		.get(workId, taskId)?.attempt_id
	return id ? getAttempt(project, workId, String(id)) : undefined
}
// 同锚点可能并行绘制多张图。重画候选只记录画师，监修沿用与该画师配对的会话。
export function assetSessions(
	project: DomainProject,
	workId: string,
	assetId: string,
	anchorKind: AnchorKind,
	anchorId: string,
) {
	const pair = project.database
		.prepare(
			'SELECT session_id AS painter, supervisor_id AS art_supervisor FROM asset_attempt WHERE work_id=? AND asset_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1',
		)
		.get(workId, assetId)
	function owner(id: unknown) {
		if (typeof id !== 'string' || isManualSession(id) || isChildSession(id))
			return
		const session = project.store.getSession(id)
		if (session?.workId === workId) return session
	}
	const assigned = owner(pair?.painter)
	const inspector =
		assigned?.role === 'art_supervisor' ? assigned : owner(pair?.art_supervisor)
	const painter =
		assigned?.role === 'painter' ? assigned : owner(inspector?.linkedSessionId)
	if (painter?.role === 'painter') {
		const supervisor =
			inspector?.role === 'art_supervisor'
				? inspector
				: project.store
						.listSessions(workId, {
							role: 'art_supervisor',
							anchorKind,
							anchorId,
						})
						.find((s) => s.linkedSessionId === painter.sessionId)
		return { painter, art_supervisor: supervisor }
	}
	return {
		painter: project.store.findSessionByAnchor(
			workId,
			'painter',
			anchorKind,
			anchorId,
		),
		art_supervisor:
			inspector?.role === 'art_supervisor'
				? inspector
				: project.store.findSessionByAnchor(
						workId,
						'art_supervisor',
						anchorKind,
						anchorId,
					),
	}
}

export function createAttempt(project: DomainProject, request: NewAttempt) {
	const {
		workId,
		assetId,
		input,
		attemptId = randomUUID(),
		itemId = randomUUID(),
		taskId = randomUUID(),
		executionId = randomUUID(),
	} = request
	const now = Date.now()
	if (!request.executionId) {
		const store = new ExecutionStore(project)
		store.create({
			workId,
			executionId,
			taskId,
			sessionId: request.sessionId ?? undefined,
			inputRef: request.input,
		})
		store.start(executionId)
	}
	project.database
		.prepare(`INSERT INTO asset_attempt(attempt_id,task_id,execution_id,work_id,asset_id,item_id,input_ref,chapter_id,scene_id,usage,session_id,batch_id,status,candidate_id,instruction,request_key,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?)`)
		.run(
			attemptId,
			taskId,
			executionId,
			workId,
			assetId,
			itemId,
			JSON.stringify(input),
			input.chapterId ?? null,
			input.sceneId ?? null,
			input.usage,
			request.sessionId ?? null,
			request.groupId ?? null,
			request.candidateId ?? null,
			request.instruction ?? null,
			request.requestKey ?? null,
			now,
			now,
		)
	return getAttempt(project, workId, attemptId)
}
export function transition(
	project: DomainProject,
	a: Attempt,
	status: AttemptStatus,
	patch: {
		sessionId?: string
		supervisorId?: string
		groupId?: string
		candidateId?: string
		error?: string
		result?: ContentRef
		executionId?: string
	} = {},
) {
	project.database
		.prepare(
			`UPDATE asset_attempt SET status=?,session_id=coalesce(?,session_id),supervisor_id=coalesce(?,supervisor_id),batch_id=coalesce(?,batch_id),candidate_id=coalesce(?,candidate_id),error_ref=?,output_ref=?,updated_at=?,execution_id=coalesce(?,execution_id) WHERE attempt_id=? AND work_id=?`,
		)
		.run(
			status,
			patch.sessionId ?? null,
			patch.supervisorId ?? null,
			patch.groupId ?? null,
			patch.candidateId ?? null,
			patch.error ?? null,
			patch.result ? JSON.stringify(patch.result) : null,
			Date.now(),
			patch.executionId ?? null,
			a.attemptId,
			a.workId,
		)
	return getAttempt(project, a.workId, a.attemptId)
}
export function trackImageRequest(
	project: DomainProject,
	workId: string,
	assetId: string,
	requestKey: string,
	input: InputRef,
) {
	const attempt = currentAttempt(project, workId, assetId)
	if (!attempt) return
	// 计划快照可能包含超出本次模型上限的参考图，重试须沿用实际送绘的版本。
	const captured = {
		...attempt.input,
		baseAssetId: input.baseAssetId,
		baseRef: input.baseRef,
		styleRef: input.styleRef,
		styleSnapshotRef: input.styleSnapshotRef,
	}
	project.database
		.prepare(
			'UPDATE asset_attempt SET request_key=?,provider_ref=NULL,input_ref=? WHERE attempt_id=?',
		)
		.run(requestKey, JSON.stringify(captured), attempt.attemptId)
	// 批次执行没有单一图片输入，仅同步单图任务。
	project.database
		.prepare(
			"UPDATE task_execution SET input_ref=? WHERE execution_id=? AND task_id=? AND task_kind='asset' AND status='running'",
		)
		.run(JSON.stringify(captured), attempt.executionId, attempt.taskId)
}

// 和候选、请求回执一起提交。即使画师在返回工具结果前退出，也知道该验收哪一张。
export function recordAttemptCandidate(
	project: DomainProject,
	workId: string,
	attemptId: string,
	requestKey: string,
	candidateId: string,
	groupId: string,
) {
	project.database
		.prepare(
			`UPDATE asset_attempt SET candidate_id=?,batch_id=? WHERE work_id=? AND attempt_id=? AND request_key=? AND status='painting'`,
		)
		.run(candidateId, groupId, workId, attemptId, requestKey)
}

// 只恢复本次请求绑定的绘制；普通批次已经交付时，单独排回这张图，不重开整批。
export function approveImageRetry(
	project: DomainProject,
	workId: string,
	requestKey: string,
	assetId: string,
	ownerExecutionId: string,
) {
	const db = project.database
	const row = db
		.prepare(
			`SELECT a.attempt_id,e.task_kind,e.status,e.task_id FROM asset_attempt a
			 JOIN task_execution e ON e.execution_id=a.execution_id AND e.work_id=a.work_id
			 WHERE a.work_id=? AND a.request_key=? AND a.asset_id=? AND a.execution_id=?
			 AND a.status IN ('unknown','interrupted','painting')`,
		)
		.get(workId, requestKey, assetId, ownerExecutionId)
	if (!row) return
	const a = getAttempt(project, workId, String(row.attempt_id))
	db.prepare(
		"UPDATE crew_item SET status='in_progress' WHERE work_id=? AND item_id=? AND failed_attempt_id=? AND source_kind='asset_failure' AND status='open'",
	).run(workId, a.itemId, a.attemptId)
	// 返工的候选只进原对比组，不能当成正式配图自动采用。
	const candidateOnly = row.task_kind === 'batch' && row.task_id === a.taskId
	const rework =
		candidateOnly &&
		db
			.prepare(
				`SELECT input_ref FROM rework_target WHERE work_id=? AND task_id=? AND target_id=? AND group_id=? AND execution_id=?`,
			)
			.get(workId, a.taskId, assetId, a.groupId, ownerExecutionId)
	if (candidateOnly ? !rework : !attemptIsCurrent(project, a))
		throw new DomainProjectError('conflict', assetInputChanged)
	if (row.task_kind === 'asset') {
		transition(project, a, 'interrupted')
	} else {
		const demand: ProductionDemand = {
			...productionDemand(workId),
			kind: rework ? 'batch' : 'asset',
			targetId: assetId,
			taskId: a.taskId,
			inputRef: rework ? JSON.parse(String(rework.input_ref)) : a.input,
		}
		if (rework && row.status === 'interrupted')
			new ExecutionStore(project).supersede(ownerExecutionId)
		const executionId = requestTask(project, demand)
		if (executionId !== demand.executionId)
			throw new DomainProjectError('conflict', '该图已有待交付绘制。')
		if (rework)
			db.prepare(
				"UPDATE rework_target SET status='queued',error_ref=NULL,execution_id=? WHERE work_id=? AND task_id=?",
			).run(executionId, workId, a.taskId)
		transition(project, a, 'queued', { executionId })
	}
}

export function attemptIsCurrent(project: DomainProject, attempt: Attempt) {
	const { workId, assetId, input } = attempt
	const chapter = input.chapterId
		? project.database
				.prepare(
					'SELECT revision,publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
				)
				.get(workId, input.chapterId)
		: undefined
	const asset = project.store.getAsset(workId, assetId)
	return (
		(!input.chapterId ||
			(chapter &&
				chapter.revision === input.inputChapterRevision &&
				(chapter.publication_id ?? undefined) === input.publicationId)) &&
		(input.assetRevision === 0
			? !asset || (asset.revision === 1 && asset.status === 'pending')
			: asset?.revision === input.assetRevision) &&
		((!attempt.requestKey && !input.styleSnapshotRef && !input.target) ||
			(asset?.kind ?? input.target?.kind) === 'style' ||
			primaryStyle(project, workId)?.currentContent?.contentId ===
				input.styleRef?.contentId) &&
		(!input.baseAssetId ||
			project.store.getAsset(workId, input.baseAssetId)?.currentContent
				?.contentId === input.baseRef?.contentId)
	)
}

// 旧选择的回执始终指向原尝试。仍缺件时，用当前正式依据接着画，不要人再点一次。
export const assetInputChanged = '创作依据已经更新，请重新处理这张图。'
/** 重新画时按现在的剧本、画风和基准图来，不拿第一次的旧依据去比。 */
function currentInput(
	project: DomainProject,
	asset: Pick<
		AssetRecord,
		'workId' | 'kind' | 'revision' | 'currentContent'
	> & { baseAssetId?: AssetRecord['baseAssetId'] },
	input: Attempt['input'],
): Attempt['input'] {
	const { workId } = asset
	const chapter = input.chapterId
		? project.database
				.prepare(
					'SELECT revision,publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
				)
				.get(workId, input.chapterId)
		: undefined
	const baseAssetId = asset.baseAssetId ?? input.baseAssetId
	const latest = (
		frozen: ContentRef | undefined,
		now: ContentRef | null | undefined,
	) =>
		frozen && frozen.contentId === now?.contentId ? frozen : (now ?? undefined)
	const styleRef =
		asset.kind === 'style'
			? undefined
			: latest(input.styleRef, primaryStyle(project, workId)?.currentContent)
	return {
		...input,
		assetRevision: asset.revision,
		inputChapterRevision: chapter ? Number(chapter.revision) : undefined,
		publicationId: chapter?.publication_id
			? String(chapter.publication_id)
			: undefined,
		contentRef: asset.currentContent ?? undefined,
		baseAssetId,
		baseRef: baseAssetId
			? latest(
					input.baseRef,
					project.store.getAsset(workId, baseAssetId)?.currentContent,
				)
			: undefined,
		styleRef,
		styleSnapshotRef:
			styleRef === input.styleRef ? input.styleSnapshotRef : undefined,
	}
}
export function supersedeAssetTask(
	project: DomainProject,
	task: ProductionDemand,
) {
	const { workId, taskId, executionId } = task
	const a = attemptForTask(project, workId, taskId)
	if (!a) throw new DomainProjectError('not_found', '找不到要结清的绘制。')
	const { assetId, itemId, sessionId, groupId, input } = a
	const image =
		a.requestKey &&
		interruptedImageExecution(project, workId, assetId, a.requestKey)
	if (image) new ExecutionStore(project).supersede(image)
	transition(project, a, 'superseded', {
		error: assetInputChanged,
		executionId,
	})
	const asset = project.store.getAsset(workId, assetId)
	// 拿别的图顶着的不算有图。
	const missing =
		!asset?.currentContent || ['stale', 'placeholder'].includes(asset.status)
	if (!asset || !missing) {
		finishItem(project, workId, itemId, 'resolved')
		return
	}
	const chapter = input.chapterId
		? project.database
				.prepare(
					'SELECT revision,publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
				)
				.get(workId, input.chapterId)
		: undefined
	// 这一章还没发布：配图步骤会照新稿画，不用人处理。
	if (chapter && !chapter.publication_id) {
		if (asset.status !== 'stale')
			project.store.updateAssetStatus(workId, assetId, 'pending')
		finishItem(project, workId, itemId, 'resolved')
		return
	}
	const next = createAttempt(project, {
		workId,
		assetId,
		itemId,
		sessionId,
		groupId,
		executionId,
		input: currentInput(project, asset, input),
	})
	project.database
		.prepare(
			"UPDATE crew_item SET status='in_progress' WHERE work_id=? AND item_id=? AND status='open'",
		)
		.run(workId, itemId)
	transition(project, next, 'queued', {
		executionId: requestTask(project, {
			...productionDemand(workId),
			kind: 'asset',
			targetId: assetId,
			taskId: next.taskId,
			inputRef: next.input,
		}),
	})
}

export function requireCurrentAttempt(
	project: DomainProject,
	workId: string,
	id?: string,
) {
	if (id && !attemptIsCurrent(project, getAttempt(project, workId, id)))
		throw new DomainProjectError(
			'conflict',
			'本稿或参考图已经变更，旧候选不能覆盖。',
		)
}
export function failAttempt(
	project: DomainProject,
	a: Attempt,
	reason: string,
	status: 'failed' | 'unknown' | 'interrupted' = 'failed',
	delivery: 'formal' | 'candidate' = 'formal',
) {
	return project.store.runInTransaction(() => {
		const attempt = transition(project, a, status, { error: reason })
		const {
			workId,
			assetId,
			itemId,
			attemptId,
			sessionId,
			chapterId,
			groupId,
		} = attempt
		const asset = project.store.getAsset(workId, assetId)
		const placeholder = Boolean(
			project.database
				.prepare(
					'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
				)
				.get(workId, assetId)?.placeholder_ref,
		)
		const revision = asset?.revision ?? 0
		if (
			delivery === 'formal' &&
			asset &&
			!placeholder &&
			asset.status !== 'stale'
		)
			project.store.updateAssetStatus(workId, assetId, 'needs_attention')
		project.database
			.prepare(
				"UPDATE proposal SET status='expired',resolved_at=? WHERE work_id=? AND item_id=? AND status='pending' AND json_extract(summary_json,'$.payload.failedAttemptId')<>?",
			)
			.run(Date.now(), workId, itemId, attemptId)
		upsertItem(project, {
			workId,
			itemId,
			sourceKind: 'asset_failure',
			sourceId: itemId,
			status: 'open',
			priority: 0,
			createdAt: Date.now(),
			reason,
			impact:
				status === 'unknown'
					? '这张图可能已计费，重试可能再次收费。'
					: placeholder
						? '已使用占位，仍可继续游玩。'
						: '只处理这张图，保留本场其他成果。',
			blockingScope: placeholder ? 'none' : 'asset',
			blockedIds: placeholder ? [] : [assetId],
			target: {
				kind: 'asset',
				id: assetId,
				assetId,
				revision,
				...(asset?.currentContent ? { contentRef: asset.currentContent } : {}),
			},
			ownerRoute: {
				view: 'assets',
				workId,
				itemId,
				sessionId: sessionId ?? undefined,
				chapterId: chapterId ?? undefined,
				focus: {
					kind: 'asset',
					id: assetId,
					assetId,
					objectRevision: revision,
				},
			},
			sessionId: sessionId ?? undefined,
			chapterId: chapterId ?? undefined,
			groupId: groupId ?? undefined,
			failedAttemptId: attemptId,
			actions: [
				'same',
				'rephrase',
				'change_visual',
				'usePlaceholder',
				'skip',
				...(attempt.candidateId ? ['choose_asset'] : []),
			],
		})
		return attempt
	})
}
export function completeAttempt(
	project: DomainProject,
	a: Attempt,
	content: ContentRef,
) {
	return project.store.runInTransaction(() => {
		const done = transition(project, a, 'adopted', { result: content })
		finishItem(project, a.workId, a.itemId, 'resolved', {
			workId: a.workId,
			view: 'assets',
			itemId: a.itemId,
		})
		project.database
			.prepare(
				`UPDATE asset_resolution SET result_ref=json_set(?,'$.expectedRevision',json_extract(result_ref,'$.expectedRevision')) WHERE current_attempt_id=?`,
			)
			.run(JSON.stringify(content), a.attemptId)
		return done
	})
}
export function registerInspectionFailure(
	project: DomainProject,
	input: {
		workId: string
		assetId: string
		sessionId: string
		reason: string
		visual: string
		candidateId?: string
		groupId?: string
		attemptId?: string
		planRevision?: string
	},
) {
	const { workId, assetId, sessionId } = input
	const asset = project.store.getAsset(workId, assetId)
	if (input.candidateId && !asset)
		throw new DomainProjectError('not_found', '找不到本次监修的素材。')
	const revision = asset?.revision ?? 0
	const active = currentAttempt(project, workId, assetId)
	const prior = project.database
		.prepare(
			`SELECT a.attempt_id FROM asset_attempt a JOIN crew_item i ON i.work_id=a.work_id AND i.failed_attempt_id=a.attempt_id WHERE a.work_id=? AND a.asset_id=? AND i.status='open' AND a.candidate_id IS ? AND json_extract(i.target_ref,'$.revision')=?`,
		)
		.get(workId, assetId, input.candidateId ?? null, revision)
	if (!active && prior)
		return getAttempt(project, workId, String(prior.attempt_id))
	const frozen = asset
		? { usage: asset.kind }
		: (active?.input ?? inspectionTarget(project, workId, sessionId))
	const attempt =
		active ??
		createAttempt(project, {
			...input,
			sessionId,
			input: {
				description: input.visual,
				assetId,
				assetRevision: revision,
				...frozen,
				planRevision: input.planRevision ?? randomUUID(),
				upstreamResultRefs: [],
				contentRef: asset?.currentContent ?? undefined,
			},
		})
	const result = failAttempt(project, attempt, input.reason)
	if (!active)
		new ExecutionStore(project).deliver(attempt.executionId, attempt.attemptId)
	return result
}
// 修订 0 只描述空目标。认领前不建行，批准或重试时才把冻结的归属、绘制依据写入本作。
export function failureTarget(project: DomainProject, a: Attempt) {
	const { workId, assetId, input } = a
	const existing = project.store.getAsset(workId, assetId)
	if (existing) return existing
	const work = project.store.getWork(workId)
	if (
		!work ||
		input.assetRevision !== 0 ||
		!input.target ||
		input.assetId !== assetId ||
		!attemptIsCurrent(project, a)
	)
		throw new DomainProjectError('conflict', '新画面的归属或依据已经更新。')
	const { kind, anchorId } = input.target
	const owner =
		kind === 'cg'
			? { chapterId: anchorId }
			: kind === 'character'
				? { characterId: anchorId }
				: kind === 'location'
					? { locationId: anchorId }
					: {}
	return {
		workId,
		assetId,
		kind,
		scopeLevel: 'work' as const,
		scopeId: workId,
		filePath: activeAssetPath(work.volumeId, workId, assetId),
		revision: 0,
		currentContent: null,
		metadata: { ...owner, description: input.description },
	}
}
function hasLocalImageDelivery(
	project: DomainProject,
	attempt: Attempt,
	revision: number,
) {
	return Boolean(
		attempt.requestKey &&
			attempt.input.assetRevision === revision &&
			imageDeliveryCheckpoint(
				project,
				attempt.workId,
				attempt.assetId,
				revision,
				attempt.requestKey,
			)?.available,
	)
}
export function validateFailure(project: DomainProject, b: FailureBinding) {
	const a = getAttempt(project, b.workId, b.failedAttemptId)
	const asset = failureTarget(project, a)
	const row = project.database
		.prepare(
			`SELECT status,failed_attempt_id,json_extract(target_ref,'$.revision') revision FROM crew_item WHERE work_id=? AND item_id=? AND source_kind='asset_failure'`,
		)
		.get(b.workId, b.itemId)
	if (
		a.assetId !== b.assetId ||
		a.itemId !== b.itemId ||
		row?.failed_attempt_id !== a.attemptId ||
		row.status !== 'open' ||
		row.revision !== b.expectedRevision ||
		asset.revision !== b.expectedRevision
	)
		throw new DomainProjectError('conflict', '素材或失败记录已更新。')
	return a
}
export function selectedResolution(project: DomainProject, b: FailureBinding) {
	const row = project.database
		.prepare(
			`SELECT r.item_id,r.choice,r.claim_id,r.current_attempt_id,json_extract(r.result_ref,'$.expectedRevision') revision,a.asset_id FROM asset_resolution r JOIN asset_attempt a ON a.work_id=r.work_id AND a.item_id=r.item_id AND a.attempt_id=r.failed_attempt_id WHERE r.work_id=? AND r.failed_attempt_id=?`,
		)
		.get(b.workId, b.failedAttemptId)
	if (!row) return
	if (
		row.item_id !== b.itemId ||
		row.asset_id !== b.assetId ||
		row.revision !== b.expectedRevision
	)
		throw new DomainProjectError('conflict', '此回执不属于该图。')
	return {
		choice: row.choice as ResolutionChoice,
		claimId: String(row.claim_id),
		attemptId: String(row.current_attempt_id ?? b.failedAttemptId),
	}
}
export function claimFailure(
	project: DomainProject,
	b: FailureBinding,
	choice: ResolutionChoice,
	options: {
		claimId?: string
		proposalId?: string
		currentAttemptId?: string
	} = {},
) {
	const a = validateFailure(project, b)
	const { claimId = randomUUID(), proposalId, currentAttemptId } = options
	// 普通重试没有核对原请求的身份，不能代替逐张授权。采用或上传等本地处理不再发图。
	if (
		(choice === 'same' ||
			choice === 'rephrase' ||
			choice === 'change_visual') &&
		unverifiedImageRequests(project, b.workId).has(b.assetId)
	)
		throw new DomainProjectError(
			'conflict',
			'这张图可能已计费，请先核对原请求再单独重试。',
		)
	if (a.requestKey)
		project.database
			.prepare(
				"UPDATE model_request SET retry_approved_at=? WHERE request_key=? AND state='unknown'",
			)
			.run(Date.now(), a.requestKey)
	// 保存这次失效的改画面提案，迟到的批准和回执查询都不能按“同图最近一次”倒推。
	const proposal =
		proposalId ??
		project.database
			.prepare(`SELECT proposal_id FROM proposal
 WHERE work_id=? AND item_id=? AND target_id=? AND target_revision=? AND action_kind='art.desensitize' AND status='pending'
 AND json_extract(summary_json,'$.payload.failedAttemptId')=?`)
			.get(b.workId, b.itemId, b.assetId, b.expectedRevision, b.failedAttemptId)
			?.proposal_id
	project.database
		.prepare(
			`INSERT INTO asset_resolution(work_id,item_id,failed_attempt_id,proposal_id,claim_id,choice,current_attempt_id,result_ref) VALUES(?,?,?,?,?,?,?,json_object('expectedRevision',?))`,
		)
		.run(
			b.workId,
			b.itemId,
			b.failedAttemptId,
			proposal ?? null,
			claimId,
			choice,
			currentAttemptId ?? null,
			b.expectedRevision,
		)
	project.database
		.prepare(
			"UPDATE proposal SET status='expired',resolved_at=? WHERE work_id=? AND item_id=? AND status='pending' AND proposal_id IS NOT ?",
		)
		.run(Date.now(), b.workId, b.itemId, proposalId ?? null)
	finishItem(project, b.workId, b.itemId, 'in_progress')
	return a
}
export function retryDemand(
	project: DomainProject,
	a: Attempt,
	attemptId: string,
	...request:
		| [mode: 'same' | 'rephrase', instruction?: string]
		| [mode: 'change_visual', instruction: string]
) {
	const [mode, instruction] = request
	const { workId, assetId, itemId } = a
	const target = failureTarget(project, a)
	const asset =
		target.revision === 0
			? project.store.upsertAsset({ ...target, status: 'pending', revision: 1 })
			: target
	const description =
		mode === 'change_visual' ? instruction : a.input.description
	const input = { ...currentInput(project, asset, a.input), description }
	const demand: ProductionDemand = {
		...productionDemand(workId),
		kind: 'asset',
		targetId: assetId,
		inputRef: input,
	}
	const hint = [
		mode === 'rephrase'
			? '仅改写措辞，保持原画面内容不变。' + (instruction ?? '')
			: '',
		a.instruction,
	]
		.filter(Boolean)
		.join('\n')
	// 监修明确提出改画面时，候选仍可由用户选用，但不能当成漏审的图自动采用。
	const reuse =
		mode === 'same' &&
		asset.revision === a.input.assetRevision &&
		!(
			a.candidateId &&
			project.database
				.prepare(
					`SELECT 1 FROM proposal WHERE work_id=? AND target_id=? AND action_kind='art.desensitize'
					AND json_extract(summary_json,'$.payload.failedAttemptId')=?
					AND json_extract(summary_json,'$.payload.originalVisual') IS NOT NULL`,
				)
				.get(workId, assetId, a.attemptId)
		)
	createAttempt(project, {
		...demand,
		workId,
		assetId,
		itemId,
		attemptId,
		candidateId: reuse ? a.candidateId : null,
		groupId: reuse ? a.groupId : null,
		requestKey:
			reuse && hasLocalImageDelivery(project, a, asset.revision)
				? a.requestKey
				: null,
		sessionId: a.sessionId,
		instruction: hint || null,
		input,
	})
	return demand
}
export function intervene<T>(
	project: DomainProject,
	workId: string,
	sessionId: string,
	id: string,
	timing: 'interrupt_one' | 'next_image',
	instruction: string,
	record: () => T,
) {
	const a = getAttempt(project, workId, id)
	if (
		a.sessionId !== sessionId ||
		!['queued', 'painting', 'inspecting'].includes(a.status)
	)
		throw new DomainProjectError('conflict', '当前会话中已没有这次绘制。')
	const controller =
		timing === 'interrupt_one' ? controllers.get(id) : undefined
	if (timing === 'interrupt_one' && !controller)
		throw new DomainProjectError('conflict', '该图尚未开始绘制。')
	const result = project.store.runInTransaction(() => {
		project.database
			.prepare(
				'UPDATE asset_attempt SET timing=?,instruction=? WHERE attempt_id=?',
			)
			.run(timing, instruction, id)
		return record()
	})
	controller?.abort(new Error('仅中止所选绘制。'))
	return result
}
