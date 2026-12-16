import { randomUUID } from 'node:crypto'
import {
	persistUiCard,
	type UiCard,
	type UiCardField,
} from '../../../agent-runtime'
import {
	adoptFormalAssetCandidate,
	failAttempt,
	getAssetCandidate,
	getAttempt,
	registerInspectionFailure,
	registerPainterCandidate,
	rejectAssetCandidate,
	requireCurrentAttempt,
} from '../../../domain/assets'
import type {
	AssetKind,
	AssetRecord,
	DomainProject,
	SessionRecord,
} from '../../../domain/project'
import { withAssetWriteLock } from '../../../domain/script'
import { findOrCreateProducerSession } from '../../tools'
import { sanitizeChineseFeedback } from './shared'
import type { AssetPoolTask } from './types'

export function createContentPolicyProposal(input: {
	project: DomainProject
	workId: string
	task: AssetPoolTask
	assetLabel: string
	reason: string
	versionId?: string
	failedAttemptId?: string
	proposedVisual?: string
}): string {
	const { project, workId, task, assetLabel, reason, versionId } = input
	const safeReason = sanitizeChineseFeedback(
		reason,
		'画面内容触发模型合规策略，需要创作者确认调整方案。',
	)
	const producerSession = findOrCreateProducerSession(project, workId)
	const failureId = input.failedAttemptId ?? task.currentAttemptId
	const failed = failureId
		? getAttempt(project, workId, failureId)
		: registerInspectionFailure(project, {
				workId,
				assetId: task.assetId,
				sessionId: producerSession.sessionId,
				reason: safeReason,
				visual: task.promptSummary ?? assetLabel,
				candidateId: versionId,
			})
	const existing = project.database
		.prepare(
			"SELECT proposal_id FROM proposal WHERE work_id=? AND status='pending' AND json_extract(summary_json,'$.payload.failedAttemptId')=?",
		)
		.get(workId, failed.attemptId)
	if (existing && !input.proposedVisual) return String(existing.proposal_id)
	if (existing)
		project.database
			.prepare(`UPDATE proposal SET status='expired',resolved_at=?
 WHERE work_id=? AND status='pending' AND action_kind='art.desensitize'
 AND json_extract(summary_json,'$.payload.failedAttemptId')=?`)
			.run(Date.now(), workId, failed.attemptId)
	if (!input.failedAttemptId && failed.status !== 'failed')
		failAttempt(project, failed, safeReason)
	const previousVisual = failed.input.description
	const proposedVisual =
		input.proposedVisual ??
		`改用环境远景与物件暗示画外事件，保留「${previousVisual}」中的场景、光线与叙事重点，不直接呈现受限细节。`
	const proposalId = randomUUID()
	const title = `确认降敏调整「${assetLabel}」`
	const fields: UiCardField[] = [
		{ label: '目标资产', value: assetLabel },
		{ label: '原因', value: safeReason },
		{ label: '原画面方案', value: previousVisual },
		{ label: '新画面方案', value: proposedVisual },
	]
	const card: UiCard = {
		cardId: proposalId,
		kind: 'proposal',
		status: 'pending_confirm',
		title,
		summary: safeReason,
		fields,
		assetIds: [task.assetId],
		actions: [
			{
				id: 'desensitize_confirm',
				label: '确认降敏调整',
				kind: 'danger',
				actionType: 'desensitize_confirm',
				payload: { proposalId, assetId: task.assetId },
			},
			{
				id: 'approve',
				label: '确认执行',
				kind: 'primary',
				actionType: 'approve_proposal',
				payload: { proposalId },
			},
			{
				id: 'reject',
				label: '拒绝',
				kind: 'secondary',
				actionType: 'reject_proposal',
				payload: { proposalId },
			},
		],
	}

	const entry = persistUiCard(project, producerSession.sessionId, card, {
		actor: 'art_supervisor',
		focus: { kind: 'asset', id: task.assetId, label: assetLabel },
	})
	const existingAsset = project.store.getAsset(workId, task.assetId)
	project.store.createProposal({
		proposalId,
		workId,
		sessionId: producerSession.sessionId,
		entryId: entry.entryId,
		actionKind: 'art.desensitize',
		status: 'pending',
		targetKind: 'asset',
		targetId: task.assetId,
		targetRevision: existingAsset?.revision ?? 0,
		summary: {
			title,
			summary: safeReason,
			fields,
			payload: {
				assetId: task.assetId,
				previousVisual,
				proposedVisual,
				reason: input.proposedVisual ? reason : safeReason,
				failedAttemptId: failed.attemptId,
				planRevision: failed.input.planRevision,
				...(failed.input.contentRef
					? { contentRef: failed.input.contentRef }
					: {}),
				...(failed.groupId ? { groupId: failed.groupId } : {}),
				...(versionId ? { versionId } : {}),
			},
		},
	})
	project.store.updateSessionStatus(
		producerSession.sessionId,
		'waiting_confirm',
	)
	project.store.emitSyncEntry({
		workId,
		sessionId: producerSession.sessionId,
		actor: 'art_supervisor',
		focus: { kind: 'asset', id: task.assetId, label: assetLabel },
		summary: {
			kind: 'art_desensitize_proposal',
			proposalId,
			assetId: task.assetId,
			reason: safeReason,
		},
	})

	return proposalId
}

export async function markAssetNeedsAttention(input: {
	project: DomainProject
	workId: string
	assetId: string
	signal?: AbortSignal
}): Promise<void> {
	const { project, workId, assetId, signal } = input
	await withAssetWriteLock(project, workId, assetId, () => {
		signal?.throwIfAborted()
		const existing = project.store.getAsset(workId, assetId)
		if (existing) {
			project.store.updateAssetStatus(workId, assetId, 'needs_attention')
		}
	})
}

export async function recordInspectionRejection(input: {
	project: DomainProject
	workId: string
	task: AssetPoolTask
	versionId: string
	feedback: string
	signal?: AbortSignal
}): Promise<void> {
	const { project, workId, task, versionId, feedback, signal } = input
	await withAssetWriteLock(project, workId, task.assetId, () => {
		signal?.throwIfAborted()
		const candidate = getAssetCandidate(project, versionId)
		if (candidate?.workId === workId && candidate.assetId === task.assetId) {
			rejectAssetCandidate(project, versionId, feedback)
		}
		const existingAsset = project.store.getAsset(workId, task.assetId)
		if (existingAsset) {
			project.store.upsertAsset({
				workId,
				assetId: existingAsset.assetId,
				kind: existingAsset.kind,
				scopeLevel: existingAsset.scopeLevel,
				scopeId: existingAsset.scopeId,
				baseAssetId: existingAsset.baseAssetId ?? undefined,
				filePath: existingAsset.filePath,
				status: existingAsset.status,
				currentContent: existingAsset.currentContent,
				revision: existingAsset.revision,
				depicts: existingAsset.depicts ?? undefined,
				metadata: {
					...existingAsset.metadata,
					inspectionSummary: feedback,
				},
			})
		}
	})
}

export async function adoptApprovedCandidate(input: {
	project: DomainProject
	workId: string
	groupId: string
	volumeId: string
	task: AssetPoolTask
	dbKind: AssetKind
	versionId: string
	sourcePath: string
	painterSession: SessionRecord
	promptSummary: string
	inspectionSummary: string
	signal?: AbortSignal
}): Promise<AssetRecord | null> {
	const {
		project,
		workId,
		groupId,
		volumeId,
		task,
		dbKind,
		versionId,
		sourcePath,
		painterSession,
		promptSummary,
		inspectionSummary,
		signal,
	} = input
	if (signal?.aborted) return null
	const existingCandidate = getAssetCandidate(project, versionId)
	if (
		existingCandidate?.state === 'adopted' &&
		existingCandidate.workId === workId &&
		existingCandidate.assetId === task.assetId
	) {
		return project.store.getAsset(workId, task.assetId) ?? null
	}
	if (!existingCandidate) {
		await registerPainterCandidate(project, {
			workId,
			volumeId,
			assetId: task.assetId,
			kind: dbKind,
			candidateId: versionId,
			groupId,
			filePath: sourcePath,
			baseAssetId: task.baseAssetId,
			sessionId: painterSession.sessionId,
			promptSummary,
			inspectionSummary,
			depicts: task.depicts,
			signal,
		})
	}
	const result = await adoptFormalAssetCandidate(project, {
		beforeRecord: () =>
			requireCurrentAttempt(project, workId, task.currentAttemptId),
		workId,
		volumeId,
		assetId: task.assetId,
		candidateId: versionId,
		sessionId: painterSession.sessionId,
		actor: 'painter',
		inspectionSummary,
		depicts: task.depicts,
		metadata: task.metadata,
		signal,
	})
	return result.asset
}
