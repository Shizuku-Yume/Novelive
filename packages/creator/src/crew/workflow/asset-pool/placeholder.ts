import type { UiCardField } from '../../../agent-runtime'
import {
	generatePlaceholderWebp,
	requireCurrentAttempt,
	writeAssetPlaceholder,
} from '../../../domain/assets'
import type { DomainProject, SessionRecord } from '../../../domain/project'
import { findOrCreateProducerSession } from '../../tools'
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
	invalidImage?: boolean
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
	// 表情没画成时让常态立绘顶着，台上不出现灰色占位图。
	const base =
		dbKind === 'expression' && task.baseAssetId
			? project.store.getAsset(workId, task.baseAssetId)?.currentContent
			: undefined
	const placeholderBytes = base
		? await project.readFile(base.path)
		: await generatePlaceholderWebp(toPlaceholderKind(task.kind))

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
			...(input.invalidImage && {
				invalidImageAttemptId: task.currentAttemptId,
			}),
		},
	})
	input.signal?.throwIfAborted()

	const pose = task.metadata?.pose === true
	const fallback = base ? (pose ? '原姿势' : '常态立绘') : '占位图'
	const fields: UiCardField[] = [
		{ label: '资产', value: assetLabel },
		{
			label: '当前状态',
			value: base ? `需要处理（先用${fallback}）` : '需要处理（占位图）',
		},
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
			title: base
				? `${pose ? '动作' : '表情'}没画好，先用${fallback}`
				: '画面未完成，已暂用占位图',
			summary: `「${assetLabel}」没有画成，先用${fallback}顶着，等你处理：${safeReason}`,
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
