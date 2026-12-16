import type { UiCardField } from '../../../agent-runtime'
import {
	requireCurrentAttempt,
	writeAssetPlaceholder,
} from '../../../domain/assets'
import type { DomainProject, SessionRecord } from '../../../domain/project'
import {
	findOrCreateProducerSession,
	generatePlaceholderWebp,
} from '../../tools'
import { writePainterCard } from './cards'
import {
	sanitizeChineseFeedback,
	toDbAssetKind,
	toPlaceholderKind,
} from './shared'
import type { AssetPoolTask, AssetPoolTaskResult } from './types'

export async function fallbackToPlaceholder(input: {
	project: DomainProject
	workId: string
	volumeId: string
	task: AssetPoolTask
	painterSession: SessionRecord
	assetLabel: string
	attempts: number
	reason: string
	maxAttempts?: number
	signal?: AbortSignal
}): Promise<AssetPoolTaskResult> {
	const {
		project,
		workId,
		volumeId,
		task,
		painterSession,
		assetLabel,
		attempts,
		reason,
		maxAttempts,
	} = input
	input.signal?.throwIfAborted()
	if (
		task.failurePolicy !== undefined &&
		task.failurePolicy !== 'use_placeholder'
	) {
		return {
			assetId: task.assetId,
			kind: task.kind,
			status: 'needs_attention',
			attempts,
			needsAttention: true,
			lastFeedback: sanitizeChineseFeedback(
				reason,
				'未交付合格图片，请处理后再试。',
			),
			painterSessionId: painterSession.sessionId,
		}
	}
	const dbKind = toDbAssetKind(task.kind)
	const safeReason = sanitizeChineseFeedback(
		reason,
		'美术资产生成未达到验收标准，已暂落占位图。',
	)
	input.signal?.throwIfAborted()
	const placeholderBytes = await generatePlaceholderWebp(
		toPlaceholderKind(task.kind),
	)

	const result = await writeAssetPlaceholder(project, {
		beforeRecord: () =>
			requireCurrentAttempt(project, workId, task.currentAttemptId),
		workId,
		volumeId,
		assetId: task.assetId,
		kind: dbKind,
		bytes: placeholderBytes,
		baseAssetId: task.baseAssetId,
		sessionId: painterSession.sessionId,
		depicts: task.depicts,
		actor: 'painter',
		note: safeReason,
		signal: input.signal,
		metadata: {
			...task.metadata,
			needsAttention: true,
			lastFailureReason: safeReason,
		},
	})
	input.signal?.throwIfAborted()

	const fields: UiCardField[] = [
		{ label: '资产', value: assetLabel },
		{ label: '当前状态', value: '需要处理（占位图）' },
		{ label: '失败原因', value: safeReason },
		...(maxAttempts !== undefined
			? [{ label: '尝试次数', value: `${attempts}/${maxAttempts}` }]
			: []),
	]

	writePainterCard(
		project,
		painterSession.sessionId,
		{
			kind: 'asset_preview',
			status: 'warning',
			title: '重试已达上限，已暂落占位图（需要处理）',
			summary: `资产「${assetLabel}」暂未能通过制作，已暂落占位图并标记为需要处理：${safeReason}`,
			assetIds: [task.assetId],
			fields,
		},
		task.assetId,
		assetLabel,
	)

	const producerSession = findOrCreateProducerSession(project, workId)
	project.store.emitSyncEntry({
		workId,
		sessionId: producerSession.sessionId,
		actor: 'painter',
		focus: { kind: 'asset', id: task.assetId, label: assetLabel },
		summary: {
			kind: 'asset_placeholder_fallback',
			assetId: task.assetId,
			attempts,
			reason: safeReason,
		},
	})

	return {
		assetId: task.assetId,
		kind: task.kind,
		status: 'placeholder',
		needsAttention: true,
		attempts,
		filePath: result.asset.filePath,
		lastFeedback: safeReason,
		baseAssetId: task.baseAssetId,
		painterSessionId: painterSession.sessionId,
	}
}
