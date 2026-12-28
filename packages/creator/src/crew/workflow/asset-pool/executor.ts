import { randomUUID } from 'node:crypto'
import { isAbortError, type UiCard } from '../../../agent-runtime'
import {
	assetCandidateDisplayLabel,
	flaggedInspection,
	getAttempt,
	isBaseCostumeSprite,
	listAssetCandidates,
	offerRejectedCandidates,
	withAssetCandidateGroup,
} from '../../../domain/assets'
import { retainOutfitCandidate } from '../../../domain/gates'
import type { DomainProject, SessionRecord } from '../../../domain/project'
import {
	adoptApprovedCandidate,
	createContentPolicyProposal,
	markAssetNeedsAttention,
	recordInspectionRejection,
} from './adoption'
import { writePainterCard, writeSupervisorCard } from './cards'
import { fallbackToPlaceholder } from './placeholder'
import {
	DEFAULT_MAX_RETRIES,
	sanitizeChineseFeedback,
	toDbAssetKind,
} from './shared'
import type {
	AssetPoolInspectInput,
	AssetPoolInspectVerdict,
	AssetPoolPaintInput,
	AssetPoolPaintOutcome,
	AssetPoolRunOptions,
	AssetPoolTask,
	AssetPoolTaskResult,
} from './types'

const SOFTER_DRAWING =
	'图片服务的内容审核没有通过上一张。人物和这一刻的剧情不变，换含蓄的画法：背影、剪影、远景、光影，或者事发前一瞬、事后的安静画面；坠落、伤口、血、暴露和危险动作都不写进描述。'

export interface AssetPoolConcurrencyTracker {
	inFlight: number
	peakConcurrency: number
	readonly startedOrder: string[]
}

export interface AssetTaskExecutionContext {
	readonly project: DomainProject
	readonly groupId: string
	readonly workId: string
	readonly volumeId: string
	readonly signal?: AbortSignal
	readonly options: AssetPoolRunOptions
	readonly tracker: AssetPoolConcurrencyTracker
}

type Attempt = ReturnType<typeof getAttempt>
type RecordedPaint =
	| (Extract<AssetPoolPaintOutcome, { ok: true }> & { attempt: Attempt })
	| Extract<AssetPoolPaintOutcome, { ok: false }>
type AttemptHooks = {
	paint(input: AssetPoolPaintInput): Promise<RecordedPaint>
	inspect?: (
		attempt: Attempt,
		input: AssetPoolInspectInput,
	) => Promise<AssetPoolInspectVerdict>
}

export async function executeImage(
	context: AssetTaskExecutionContext,
	task: AssetPoolTask,
	painterSession: SessionRecord,
	supervisorSession: SessionRecord,
	assetLabel: string,
	hooks: AttemptHooks,
): Promise<AssetPoolTaskResult> {
	const { project, workId, groupId, volumeId, signal, options, tracker } =
		context
	if (signal?.aborted) {
		return {
			assetId: task.assetId,
			kind: task.kind,
			status: 'aborted' as const,
			needsAttention: false,
			attempts: 0,
			baseAssetId: task.baseAssetId,
			painterSessionId: painterSession.sessionId,
			supervisorSessionId: supervisorSession.sessionId,
		}
	}

	tracker.inFlight += 1
	if (tracker.inFlight > tracker.peakConcurrency) {
		tracker.peakConcurrency = tracker.inFlight
	}
	tracker.startedOrder.push(task.assetId)

	try {
		await options.onTaskStart?.(task)

		const maxRetries = task.requestedAttemptId
			? 0
			: (task.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES)
		const maxAttempts = Math.max(1, 1 + maxRetries)
		const dbKind = toDbAssetKind(task.kind)
		const isBaseSprite = isBaseCostumeSprite(task.assetId, dbKind)

		const choosingOutfit = () => {
			const active = task.currentAttemptId
				? getAttempt(project, workId, task.currentAttemptId)
				: undefined
			return active?.input.usage === 'choose_outfit' ? active : undefined
		}

		// 有画好的图就先用上：监修的意见留给创作者看，总比占位图或停摆好。
		const useBestDrawing = async (
			attempts: number,
		): Promise<AssetPoolTaskResult | undefined> => {
			if (
				task.requestedAttemptId ||
				task.metadata?.pose === true ||
				choosingOutfit() ||
				(task.failurePolicy ?? 'use_placeholder') !== 'use_placeholder'
			)
				return
			const revision =
				project.store.getAsset(workId, task.assetId)?.revision ?? 0
			const best = listAssetCandidates(project, workId, task.assetId).findLast(
				(c) =>
					c.state === 'rejected' &&
					c.targetRevision === revision &&
					!/^(?:技术检查|用户放弃)/u.test(c.inspectionSummary ?? ''),
			)
			if (!best) return
			const inspectionSummary = flaggedInspection(
				best.inspectionSummary ?? '没有给出意见。',
			)
			const adopted = await adoptApprovedCandidate({
				groupId,
				project,
				workId,
				volumeId,
				task,
				dbKind,
				versionId: best.candidateId,
				sourcePath: best.filePath,
				painterSession,
				promptSummary: best.promptSummary ?? assetLabel,
				inspectionSummary,
				signal,
			})
			if (!adopted) return
			writePainterCard(
				project,
				painterSession.sessionId,
				{
					kind: 'asset_preview',
					status: 'warning',
					title: '先用这张，可以随时更换',
					summary: `「${assetLabel}」${inspectionSummary}`,
					assetIds: [task.assetId],
					candidateIds: [best.candidateId],
				},
				task.assetId,
				assetLabel,
			)
			return {
				assetId: task.assetId,
				kind: task.kind,
				status: 'approved',
				needsAttention: false,
				attempts,
				versionId: best.candidateId,
				filePath: adopted.filePath,
				lastFeedback: inspectionSummary,
				baseAssetId: task.baseAssetId,
				painterSessionId: painterSession.sessionId,
				supervisorSessionId: supervisorSession.sessionId,
			}
		}

		// 默认自己换画法重画；作品设成「失败时停下」或不许重画时，才请创作者定画面。
		const askBeforeSoftening =
			maxAttempts === 1 ||
			(task.failurePolicy ?? 'use_placeholder') !== 'use_placeholder'
		let retryFeedback: string | undefined
		let lastFailureReason = '出图或视觉验收未通过，请检查并重新生成。'
		let invalidImage = false

		let attempted = 0
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			attempted = attempt
			if (signal?.aborted) {
				return {
					assetId: task.assetId,
					kind: task.kind,
					status: 'aborted' as const,
					needsAttention: false,
					attempts: attempt - 1,
					baseAssetId: task.baseAssetId,
					painterSessionId: painterSession.sessionId,
					supervisorSessionId: supervisorSession.sessionId,
				}
			}

			writePainterCard(
				project,
				painterSession.sessionId,
				{
					kind: 'asset_preview',
					status: 'running',
					title: isBaseSprite ? '正在绘制基准造型立绘' : '正在绘制美术资产',
					summary: `正在绘制「${assetLabel}」（第 ${attempt}/${maxAttempts} 次尝试）…`,
					assetIds: [task.assetId],
					fields: [
						{
							label: '资产',
							value: assetLabel,
						},
						{
							label: '尝试次数',
							value: `${attempt}/${maxAttempts}`,
						},
					],
				},
				task.assetId,
				assetLabel,
			)

			let paintOutcome: RecordedPaint
			try {
				paintOutcome = await withAssetCandidateGroup(
					project,
					workId,
					groupId,
					() =>
						hooks.paint({
							task,
							attempt,
							maxAttempts,
							retryFeedback,
							painterSession,
							signal,
						}),
				)
			} catch (error) {
				// 画师或监修被叫停，不算这张图没通过。
				if (isAbortError(error, signal)) {
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'aborted' as const,
						needsAttention: false,
						attempts: attempt,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}
				paintOutcome = {
					ok: false,
					errorMessage: sanitizeChineseFeedback(
						error instanceof Error ? error.message : String(error),
						'生图调用发生异常，正在准备重试。',
					),
				}
			}

			// Late non-cancellable image response MUST be discarded immediately on abort.
			if (signal?.aborted) {
				return {
					assetId: task.assetId,
					kind: task.kind,
					status: 'aborted' as const,
					needsAttention: false,
					attempts: attempt,
					baseAssetId: task.baseAssetId,
					painterSessionId: painterSession.sessionId,
					supervisorSessionId: supervisorSession.sessionId,
				}
			}

			if (!paintOutcome.ok) {
				// 无效图片不是暂时故障；直接按本章策略处理，不原样重发。
				if (paintOutcome.invalidImage) {
					invalidImage = true
					lastFailureReason =
						paintOutcome.errorMessage ?? '图片服务未接受这张图。'
					break
				}
				if (
					paintOutcome.requestUncertain ||
					paintOutcome.retryExhausted ||
					paintOutcome.imagePause
				) {
					const settled =
						!paintOutcome.requestUncertain &&
						!paintOutcome.imagePause &&
						(await useBestDrawing(attempt))
					if (settled) return settled
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'needs_attention',
						needsAttention: true,
						attempts: attempt,
						baseAssetId: task.baseAssetId,
						lastFeedback: paintOutcome.errorMessage,
						imagePause: paintOutcome.imagePause,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				const errText = sanitizeChineseFeedback(
					paintOutcome.errorMessage,
					'资产绘制或技术校验未通过。',
				)
				lastFailureReason = errText

				if (paintOutcome.unsupported) {
					writePainterCard(
						project,
						painterSession.sessionId,
						{
							kind: 'asset_preview',
							status: 'error',
							title: '当前模型不支持该出图能力',
							summary: `资产「${assetLabel}」未能绘制：${errText}`,
							assetIds: [task.assetId],
							fields: [
								{
									label: '资产',
									value: assetLabel,
								},
								{ label: '失败说明', value: errText },
							],
						},
						task.assetId,
						assetLabel,
					)
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'unsupported' as const,
						needsAttention: true,
						attempts: attempt,
						lastFeedback: errText,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				if (paintOutcome.contentPolicyRevisionRequired && askBeforeSoftening) {
					const proposalId = createContentPolicyProposal({
						project,
						workId,
						task,
						assetLabel,
						reason: errText,
					})
					await markAssetNeedsAttention({
						project,
						workId,
						assetId: task.assetId,
						signal,
					})
					signal?.throwIfAborted()
					writePainterCard(
						project,
						painterSession.sessionId,
						{
							kind: 'asset_preview',
							status: 'warning',
							title: '等你确认新画法',
							summary: `资产「${assetLabel}」没有通过图片服务的内容审核，新画法等你确认。`,
							assetIds: [task.assetId],
						},
						task.assetId,
						assetLabel,
					)
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'needs_attention' as const,
						needsAttention: true,
						attempts: attempt,
						lastFeedback: errText,
						contentPolicyRevisionRequired: true,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
						proposalId,
					}
				}

				writePainterCard(
					project,
					painterSession.sessionId,
					{
						kind: 'asset_preview',
						status: attempt < maxAttempts ? 'warning' : 'error',
						title: '资产绘制未通过',
						summary: `资产「${assetLabel}」第 ${attempt} 次绘制未通过：${errText}`,
						assetIds: [task.assetId],
						...(paintOutcome.versionId
							? { candidateIds: [paintOutcome.versionId] }
							: {}),
						fields: [
							{
								label: '资产',
								value: assetLabel,
							},
							{ label: '问题说明', value: errText },
						],
					},
					task.assetId,
					assetLabel,
				)
				retryFeedback = paintOutcome.contentPolicyRevisionRequired
					? SOFTER_DRAWING
					: errText
				continue
			}

			const versionId = paintOutcome.versionId ?? randomUUID()
			const promptSummary = sanitizeChineseFeedback(
				paintOutcome.promptSummary ?? task.promptSummary,
				'美术资产候选图绘制',
			)

			writePainterCard(
				project,
				painterSession.sessionId,
				{
					kind: 'asset_preview',
					status: 'success',
					title: '候选图绘制完成',
					summary: `资产「${assetLabel}」第 ${attempt} 次绘制完成，准备提交视觉验收。`,
					assetIds: [task.assetId],
					fields: [
						{
							label: '资产',
							value: assetLabel,
						},
						{
							label: '候选版本',
							value: assetCandidateDisplayLabel(
								project,
								workId,
								task.assetId,
								versionId,
							),
						},
					],
				},
				task.assetId,
				assetLabel,
			)

			let approved = true
			let inspectFeedback: string | undefined

			if (hooks.inspect && !task.skipInspection) {
				if (signal?.aborted) {
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'aborted' as const,
						needsAttention: false,
						attempts: attempt,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				let verdict: AssetPoolInspectVerdict
				try {
					verdict = await hooks.inspect(paintOutcome.attempt, {
						task,
						versionId,
						filePath: paintOutcome.filePath,
						attempt,
						maxAttempts,
						painterSession,
						supervisorSession,
						signal,
					})
				} catch (error) {
					if (isAbortError(error, signal)) {
						return {
							assetId: task.assetId,
							kind: task.kind,
							status: 'aborted' as const,
							needsAttention: false,
							attempts: attempt,
							baseAssetId: task.baseAssetId,
							painterSessionId: painterSession.sessionId,
							supervisorSessionId: supervisorSession.sessionId,
						}
					}
					verdict = {
						approved: false,
						needsReinspection: true,
						feedback: sanitizeChineseFeedback(
							error instanceof Error ? error.message : String(error),
							'视觉验收过程发生异常，请调整后重试。',
						),
					}
				}

				// Late inspection response MUST be discarded immediately on abort.
				if (signal?.aborted) {
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'aborted' as const,
						needsAttention: false,
						attempts: attempt,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				// 造型本来就由创作者挑：监修没给出结论时直接请他看图，不停在这里。
				if (
					!verdict.approved &&
					verdict.needsReinspection &&
					!verdict.requestUncertain &&
					choosingOutfit()
				)
					verdict = {
						approved: true,
						feedback: flaggedInspection('没有给出结论，请直接看图决定。'),
					}
				if (
					!verdict.approved &&
					(verdict.requestUncertain || verdict.needsReinspection)
				) {
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'needs_attention',
						needsAttention: true,
						attempts: attempt,
						versionId,
						baseAssetId: task.baseAssetId,
						lastFeedback: verdict.feedback,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				approved = verdict.approved
				inspectFeedback = verdict.feedback

				if (!verdict.approved) {
					const safeFeedback = sanitizeChineseFeedback(
						verdict.feedback,
						'视觉验收未通过，请根据意见重绘。',
					)
					lastFailureReason = safeFeedback

					await recordInspectionRejection({
						project,
						workId,
						task,
						versionId,
						feedback: safeFeedback,
						signal,
					})
					signal?.throwIfAborted()

					if (verdict.contentPolicyRevisionRequired && askBeforeSoftening) {
						const proposalId = createContentPolicyProposal({
							project,
							workId,
							task,
							assetLabel,
							reason: safeFeedback,
							versionId,
						})
						const policyCard: UiCard = {
							kind: 'review',
							status: 'rejected',
							title: '等你确认新画法',
							summary: `资产「${assetLabel}」没有通过内容审核，新画法等你确认：${safeFeedback}`,
							assetIds: [task.assetId],
							candidateIds: [versionId],
						}
						writeSupervisorCard(
							project,
							supervisorSession.sessionId,
							policyCard,
							task.assetId,
							assetLabel,
						)
						writePainterCard(
							project,
							painterSession.sessionId,
							policyCard,
							task.assetId,
							assetLabel,
						)
						await markAssetNeedsAttention({
							project,
							workId,
							assetId: task.assetId,
							signal,
						})
						return {
							assetId: task.assetId,
							kind: task.kind,
							status: 'needs_attention' as const,
							needsAttention: true,
							attempts: attempt,
							versionId,
							filePath: paintOutcome.filePath,
							lastFeedback: safeFeedback,
							contentPolicyRevisionRequired: true,
							baseAssetId: task.baseAssetId,
							painterSessionId: painterSession.sessionId,
							supervisorSessionId: supervisorSession.sessionId,
							proposalId,
						}
					}

					const rejectCard: UiCard = {
						kind: 'review',
						status: 'rejected',
						title: '美术验收驳回',
						summary: `资产「${assetLabel}」第 ${attempt} 次候选图未通过验收：${safeFeedback}`,
						assetIds: [task.assetId],
						candidateIds: [versionId],
						fields: [
							{
								label: '资产',
								value: assetLabel,
							},
							{
								label: '候选版本',
								value: assetCandidateDisplayLabel(
									project,
									workId,
									task.assetId,
									versionId,
								),
							},
							{ label: '验收意见', value: safeFeedback },
						],
					}
					writeSupervisorCard(
						project,
						supervisorSession.sessionId,
						rejectCard,
						task.assetId,
						assetLabel,
					)
					writePainterCard(
						project,
						painterSession.sessionId,
						rejectCard,
						task.assetId,
						assetLabel,
					)
					retryFeedback = safeFeedback
					continue
				}
			}

			if (approved) {
				const active = choosingOutfit()
				if (active) {
					const candidate = retainOutfitCandidate(
						project,
						active,
						versionId,
						options.inspectAsset && !task.skipInspection
							? sanitizeChineseFeedback(inspectFeedback, '造型候选已通过验收。')
							: undefined,
					)
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'approved',
						needsAttention: false,
						attempts: attempt,
						versionId,
						filePath: candidate.filePath,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}
				const safeInspectionSummary = sanitizeChineseFeedback(
					inspectFeedback,
					'美术视觉验收通过，已正式采用。',
				)

				const adoptedOutcome = await adoptApprovedCandidate({
					groupId,
					project,
					workId,
					volumeId,
					task,
					dbKind,
					versionId,
					sourcePath: paintOutcome.filePath,
					painterSession,
					promptSummary,
					inspectionSummary: safeInspectionSummary,
					signal,
				})

				if (!adoptedOutcome || signal?.aborted) {
					return {
						assetId: task.assetId,
						kind: task.kind,
						status: 'aborted' as const,
						needsAttention: false,
						attempts: attempt,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}

				const approvedCard: UiCard = {
					kind: 'review',
					status: 'approved',
					title: '美术验收通过',
					summary: `资产「${assetLabel}」已通过验收并正式采用。`,
					assetIds: [task.assetId],
					fields: [
						{
							label: '资产',
							value: assetLabel,
						},
						{
							label: '采用版本',
							value: assetCandidateDisplayLabel(
								project,
								workId,
								task.assetId,
								versionId,
							),
						},
						{ label: '验收说明', value: safeInspectionSummary },
					],
				}
				if (options.inspectAsset && !task.skipInspection) {
					writeSupervisorCard(
						project,
						supervisorSession.sessionId,
						approvedCard,
						task.assetId,
						assetLabel,
					)
				}
				writePainterCard(
					project,
					painterSession.sessionId,
					approvedCard,
					task.assetId,
					assetLabel,
				)

				return {
					assetId: task.assetId,
					kind: task.kind,
					status: 'approved' as const,
					needsAttention: false,
					attempts: attempt,
					versionId,
					filePath: adoptedOutcome.filePath,
					lastFeedback: safeInspectionSummary,
					baseAssetId: task.baseAssetId,
					painterSessionId: painterSession.sessionId,
					supervisorSessionId: supervisorSession.sessionId,
				}
			}
		}

		if (signal?.aborted) {
			return {
				assetId: task.assetId,
				kind: task.kind,
				status: 'aborted' as const,
				needsAttention: false,
				attempts: attempted,
				baseAssetId: task.baseAssetId,
				painterSessionId: painterSession.sessionId,
				supervisorSessionId: supervisorSession.sessionId,
			}
		}

		// 几次都没过也把画好的图交给创作者选，不让制作停在造型这一步。
		const outfit = choosingOutfit()
		if (outfit && offerRejectedCandidates(project, workId, task.assetId)) {
			const primary = outfit.candidateId
			if (primary)
				return {
					assetId: task.assetId,
					kind: task.kind,
					status: 'approved',
					needsAttention: false,
					attempts: attempted,
					versionId: primary,
					filePath: retainOutfitCandidate(project, outfit, primary).filePath,
					lastFeedback: lastFailureReason,
					painterSessionId: painterSession.sessionId,
					supervisorSessionId: supervisorSession.sessionId,
				}
		}

		if (task.requestedAttemptId)
			return {
				assetId: task.assetId,
				kind: task.kind,
				status: 'needs_attention',
				needsAttention: true,
				attempts: attempted,
				lastFeedback: lastFailureReason,
				painterSessionId: painterSession.sessionId,
				supervisorSessionId: supervisorSession.sessionId,
			}
		const settled = await useBestDrawing(attempted)
		if (settled) return settled
		const placeholderResult = await fallbackToPlaceholder({
			project,
			workId,
			volumeId,
			task,
			painterSession,
			assetLabel,
			attempts: attempted,
			maxAttempts: attempted === maxAttempts ? maxAttempts : undefined,
			reason: lastFailureReason,
			invalidImage,
			signal,
		})
		return {
			...placeholderResult,
			supervisorSessionId: supervisorSession.sessionId,
		}
	} finally {
		tracker.inFlight -= 1
	}
}
