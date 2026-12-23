import { randomUUID } from 'node:crypto'
import {
	arr,
	bool,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	defineCrewTool,
	persistUiCard,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../../agent-runtime'
import {
	type AssetCandidate,
	adoptFormalAssetCandidate,
	assetCandidateDisplayLabel,
	currentAttempt,
	getAssetCandidate,
	listAssetCandidates,
	registerInspectionFailure,
	rejectAssetCandidate,
	requireCurrentAttempt,
	workAssetLabel,
	writeAssetPlaceholder,
} from '../../../domain/assets'
import type { ProposalRecord } from '../../../domain/project'
import { withAssetWriteLock } from '../../../domain/script'
import { findOrCreateProducerSession, roleDisplayName } from '../crew-sync'
import { artError, translateArtError } from './errors'
import { CHECK_LABELS } from './labels'
import { generatePlaceholderWebp } from './technical-check'
import type { ArtToolsContext } from './types'

const styleItemVerdictSchema = obj({
	pass: bool(),
	reason: str(),
})

const artInspectSchema = obj({
	assetId: str({ minLength: 1 }),
	versionId: opt(str({ minLength: 1 })),
	verdict: oneOf(['pass', 'reject', 'desensitize_proposal'] as const),
	scores: obj({
		identity: num({ minimum: 0, maximum: 1 }),
		anchors: num({ minimum: 0, maximum: 1 }),
		description: num({ minimum: 0, maximum: 1 }),
		style: num({ minimum: 0, maximum: 1 }),
		artifacts: num({ minimum: 0, maximum: 1 }),
	}),
	styleItems: obj({
		lineWeight: styleItemVerdictSchema,
		skin: styleItemVerdictSchema,
		shadowDepth: styleItemVerdictSchema,
		fragmentTexture: styleItemVerdictSchema,
	}),
	failedChecks: arr(
		oneOf([
			'identity',
			'anchors',
			'description',
			'style',
			'artifacts',
		] as const),
	),
	feedback: str(),
	retriesExhausted: opt(bool()),
	desensitizeProposal: opt(
		obj({
			reason: str({ minLength: 1 }),
			originalVisual: str({ minLength: 1 }),
			proposedVisual: str({ minLength: 1 }),
		}),
	),
})

type ArtInspectArgs = Static<typeof artInspectSchema>

interface ArtInspectDetails {
	assetId: string
	assetLabel?: string
	versionId?: string
	verdict: ArtInspectArgs['verdict']
	feedback: string
	placeholderGenerated?: boolean
	awaitingChoice?: boolean
	proposal?: ProposalRecord
	proposalTitle?: string
	proposalSummary?: string
	proposalFields?: UiCardField[]
	errorMessage?: string
}

export function createArtInspectTool(ctx: ArtToolsContext) {
	const artInspect = defineCrewTool<typeof artInspectSchema, ArtInspectDetails>(
		{
			name: 'art_inspect',
			label: '美术视觉验收',
			description:
				'仅限美术总监调用：提交视觉审核评分与画风细项核查；通过则采用版本，拒绝且耗尽重试则生成占位图，需要降敏则向总控制片提交确认提案。',
			parameters: artInspectSchema,
			executionMode: 'sequential',
			replay: 'never',
			async execute(_toolCallId, args: ArtInspectArgs, signal) {
				const params = { ...args }
				// 模型常把候选编号填进资产编号，两个都是本作自己的编号，直接认。
				if (!ctx.project.store.getAsset(ctx.workId, params.assetId)) {
					const candidate = getAssetCandidate(ctx.project, params.assetId)
					if (candidate?.workId === ctx.workId) {
						params.assetId = candidate.assetId
						params.versionId = candidate.candidateId
					}
				}
				if (ctx.role !== 'art_supervisor') {
					return artError<ArtInspectDetails>(
						`权限不足：美术视觉验收仅限美术总监执行，当前角色为「${roleDisplayName(ctx.role)}」。`,
						{
							assetId: params.assetId,
							versionId: params.versionId,
							verdict: params.verdict,
							feedback: params.feedback,
						},
					)
				}

				{
					signal?.throwIfAborted()
					const existingAsset = ctx.project.store.getAsset(
						ctx.workId,
						params.assetId,
					)
					if (params.verdict !== 'desensitize_proposal') {
						if (!existingAsset) {
							return artError<ArtInspectDetails>(
								`未找到资产「${params.assetId}」，无法完成验收。`,
								{
									assetId: params.assetId,
									versionId: params.versionId,
									verdict: params.verdict,
									feedback: params.feedback,
									errorMessage: `未找到资产「${workAssetLabel(ctx.project, ctx.workId, params.assetId)}」，无法完成验收。`,
								},
							)
						}
						if (!params.versionId) {
							const pending = listAssetCandidates(
								ctx.project,
								ctx.workId,
								params.assetId,
							).filter((c) => c.state === 'pending')
							if (pending.length === 1)
								params.versionId = pending[0].candidateId
						}
						if (!params.versionId) {
							return artError<ArtInspectDetails>(
								'执行通过或驳回验收时必须提供候选版本编号（versionId）。',
								{
									assetId: params.assetId,
									verdict: params.verdict,
									feedback: params.feedback,
									errorMessage: '执行通过或驳回验收时必须提供候选版本编号。',
								},
							)
						}
					}

					let version: AssetCandidate | undefined
					if (params.versionId) {
						version = getAssetCandidate(ctx.project, params.versionId)
						if (
							!version ||
							version.workId !== ctx.workId ||
							version.assetId !== params.assetId
						) {
							return artError<ArtInspectDetails>(
								`未找到资产「${params.assetId}」对应的候选版本「${params.versionId}」。`,
								{
									assetId: params.assetId,
									versionId: params.versionId,
									verdict: params.verdict,
									feedback: params.feedback,
									errorMessage: `未找到资产「${workAssetLabel(ctx.project, ctx.workId, params.assetId)}」对应的候选版本。`,
								},
							)
						}
					}

					if (params.verdict === 'pass') {
						const scoreValues = Object.values(params.scores)
						const allStylePass = Object.values(params.styleItems).every(
							(item) => item.pass,
						)
						if (
							scoreValues.some((score) => score < 0.5) ||
							!allStylePass ||
							params.failedChecks.length > 0
						) {
							return artError<ArtInspectDetails>(
								'验收结论不一致：存在低于 0.5 的维度评分、未通过的画风细项或失败检查项，不能判定为通过。',
								{
									assetId: params.assetId,
									versionId: params.versionId,
									verdict: params.verdict,
									feedback: params.feedback,
								},
							)
						}

						const targetVersionId = params.versionId as string
						const attempt = currentAttempt(
							ctx.project,
							ctx.workId,
							params.assetId,
						)
						if (attempt?.input.usage === 'choose_outfit') {
							requireCurrentAttempt(ctx.project, ctx.workId, attempt.attemptId)
							if (
								attempt.candidateId !== targetVersionId ||
								version?.state !== 'pending'
							) {
								return artError<ArtInspectDetails>(
									'请验收本次绘制的造型候选。',
									{
										assetId: params.assetId,
										versionId: targetVersionId,
										verdict: params.verdict,
										feedback: params.feedback,
									},
								)
							}
							return {
								content: [
									{
										type: 'text',
										text: '造型候选已通过验收，等待创作者选择。',
									},
								],
								details: {
									assetId: params.assetId,
									versionId: targetVersionId,
									verdict: 'pass',
									feedback: params.feedback,
									awaitingChoice: true,
								},
							}
						}
						try {
							await adoptFormalAssetCandidate(ctx.project, {
								beforeRecord: () =>
									requireCurrentAttempt(
										ctx.project,
										ctx.workId,
										attempt?.attemptId,
									),
								workId: ctx.workId,
								volumeId: ctx.volumeId,
								assetId: params.assetId,
								candidateId: targetVersionId,
								sessionId: ctx.sessionId,
								actor: ctx.role,
								inspectionSummary: sanitizeCardText(
									params.feedback || '美术总监视觉验收通过。',
								),
								metadata: {
									auditScores: params.scores,
									styleItems: params.styleItems,
								},
								signal,
							})
						} catch (error) {
							if (
								signal?.aborted ||
								(error instanceof Error && error.name === 'AbortError')
							) {
								throw error
							}
							const msg = translateArtError(
								error,
								'正式采用候选版本时发生异常，请核对资产归属与画风状态。',
							)
							return artError<ArtInspectDetails>(msg, {
								assetId: params.assetId,
								versionId: params.versionId,
								verdict: params.verdict,
								feedback: params.feedback,
								errorMessage: msg,
							})
						}
						return {
							content: [
								{
									type: 'text',
									text: `资产「${workAssetLabel(ctx.project, ctx.workId, params.assetId)}」版本「${targetVersionId}」验收通过，已设为当前可用版本。`,
								},
							],
							details: {
								assetId: params.assetId,
								versionId: params.versionId,
								verdict: 'pass',
								feedback: params.feedback,
							},
						}
					}

					if (params.verdict === 'reject' && existingAsset && version) {
						const feedback = sanitizeCardText(params.feedback)
						const metadata = {
							inspectionSummary: feedback,
							failedChecks: params.failedChecks,
							auditScores: params.scores,
							styleItems: params.styleItems,
						}
						// 池内只记录驳回。重试次数和失败策略由调度池裁定，不能提前改写正式图。
						const placeholderGenerated =
							params.retriesExhausted === true &&
							!currentAttempt(ctx.project, ctx.workId, params.assetId)
						if (placeholderGenerated) {
							const placeholderKind =
								existingAsset.kind === 'character' ||
								existingAsset.kind === 'expression'
									? 'character'
									: existingAsset.kind === 'location' ||
											existingAsset.kind === 'variant'
										? 'location'
										: 'cg'
							const bytes = await generatePlaceholderWebp(placeholderKind)
							await writeAssetPlaceholder(ctx.project, {
								workId: ctx.workId,
								volumeId: ctx.volumeId,
								assetId: params.assetId,
								kind: existingAsset.kind,
								targetRevision: version.targetRevision,
								bytes,
								metadata: { ...metadata, needsAttention: true },
								needsAttention: true,
								sessionId: ctx.sessionId,
								actor: ctx.role,
								note: feedback,
								signal,
								onRecord: () =>
									rejectAssetCandidate(
										ctx.project,
										version.candidateId,
										feedback,
									),
							})
						} else {
							await withAssetWriteLock(
								ctx.project,
								ctx.workId,
								params.assetId,
								() => {
									signal?.throwIfAborted()
									ctx.project.store.runInTransaction(() => {
										rejectAssetCandidate(
											ctx.project,
											version.candidateId,
											feedback,
										)
										const latest = ctx.project.store.getAsset(
											ctx.workId,
											params.assetId,
										)
										if (latest)
											ctx.project.store.upsertAsset({
												...latest,
												metadata: { ...latest.metadata, ...metadata },
											})
									})
								},
							)
						}
						return {
							content: [
								{
									type: 'text',
									text: placeholderGenerated
										? '已驳回该候选并写入需要处理的占位图。'
										: `已驳回资产「${params.assetId}」的候选图：${feedback}`,
								},
							],
							details: {
								assetId: params.assetId,
								versionId: version.candidateId,
								verdict: 'reject',
								feedback: params.feedback,
								placeholderGenerated,
							},
						}
					}

					if (!params.desensitizeProposal) {
						return artError<ArtInspectDetails>(
							'提交降敏确认提案时必须提供 desensitizeProposal（含原因、原视觉描述与降敏后方案）。',
							{
								assetId: params.assetId,
								versionId: params.versionId,
								verdict: params.verdict,
								feedback: params.feedback,
								errorMessage:
									'提交降敏确认提案时必须提供降敏调整方案（含原因、原视觉描述与降敏后方案）。',
							},
						)
					}

					const producerSession = findOrCreateProducerSession(
						ctx.project,
						ctx.workId,
					)
					const failure = registerInspectionFailure(ctx.project, {
						workId: ctx.workId,
						assetId: params.assetId,
						sessionId: version?.sessionId ?? ctx.sessionId,
						reason: params.desensitizeProposal.reason,
						visual: params.desensitizeProposal.originalVisual,
						candidateId: params.versionId,
						groupId: version?.groupId,
					})
					const proposalId = randomUUID()
					const title = `换个画法重画「${workAssetLabel(ctx.project, ctx.workId, params.assetId)}」`
					const summary = sanitizeCardText(params.desensitizeProposal.reason)
					const fields: UiCardField[] = [
						{
							label: '目标资产',
							value: workAssetLabel(ctx.project, ctx.workId, params.assetId),
						},
						{ label: '原因', value: summary },
						{
							label: '原视觉方案',
							value: sanitizeCardText(
								params.desensitizeProposal.originalVisual,
							),
						},
						{
							label: '建议调整方案',
							value: sanitizeCardText(
								params.desensitizeProposal.proposedVisual,
							),
						},
					]

					const confirmCard: UiCard = {
						cardId: proposalId,
						kind: 'proposal',
						status: 'pending_confirm',
						title: sanitizeCardText(title),
						summary,
						fields,
						assetIds: [params.assetId],
						actions: [
							{
								id: 'desensitize_confirm',
								label: '换画法重画',
								kind: 'danger',
								actionType: 'desensitize_confirm',
								payload: { proposalId, assetId: params.assetId },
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
					const cardEntry = persistUiCard(
						ctx.project,
						producerSession.sessionId,
						confirmCard,
						{ actor: 'assistant' },
					)
					const proposal = ctx.project.store.createProposal({
						proposalId,
						workId: ctx.workId,
						sessionId: producerSession.sessionId,
						entryId: cardEntry.entryId,
						actionKind: 'art.desensitize',
						status: 'pending',
						targetKind: 'asset',
						targetId: params.assetId,
						targetRevision: existingAsset?.revision ?? 0,
						summary: {
							title,
							summary,
							fields,
							payload: {
								assetId: params.assetId,
								...(params.versionId ? { versionId: params.versionId } : {}),
								...params.desensitizeProposal,
								previousVisual: params.desensitizeProposal.originalVisual,
								failedAttemptId: failure.attemptId,
								planRevision: failure.input.planRevision,
								...(failure.input.contentRef
									? { contentRef: failure.input.contentRef }
									: {}),
								...(failure.groupId ? { groupId: failure.groupId } : {}),
							},
						},
					})
					ctx.project.store.updateSessionStatus(
						producerSession.sessionId,
						'waiting_confirm',
					)
					ctx.project.store.emitSyncEntry({
						sourceSessionId: ctx.sessionId,
						workId: ctx.workId,
						sessionId: producerSession.sessionId,
						actor: ctx.role,
						summary: {
							kind: 'art_desensitize_proposal',
							proposalId: proposal.proposalId,
							assetId: params.assetId,
							reason: summary,
						},
					})

					return {
						content: [
							{
								type: 'text',
								text: `已提交换画法的方案「${title}」（编号 ${proposal.proposalId}），等待创作者确认后执行。`,
							},
						],
						details: {
							assetId: params.assetId,
							...(params.versionId ? { versionId: params.versionId } : {}),
							verdict: 'desensitize_proposal',
							feedback: params.feedback,
							proposal,
							proposalTitle: title,
							proposalSummary: summary,
							proposalFields: fields,
						},
					}
				}
			},
			present(args, result, context): UiCard {
				if (context.status === 'error' || result?.isError) {
					return {
						kind: 'review',
						status: 'error',
						title: '美术验收失败',
						summary: sanitizeCardText(
							result?.details?.errorMessage ?? '提交美术验收结论时发生异常。',
						),
						assetIds: [args.assetId],
					}
				}
				if (!result?.details) {
					return {
						kind: 'review',
						status: 'running',
						title: '正在提交美术验收结论',
						summary: `正在处理资产「${workAssetLabel(ctx.project, ctx.workId, args.assetId)}」的验收结果…`,
						assetIds: [args.assetId],
					}
				}

				const { details } = result
				if (details.verdict === 'desensitize_proposal') {
					const proposalId = details.proposal?.proposalId
					return {
						...(proposalId ? { cardId: proposalId } : {}),
						kind: 'proposal',
						status: 'pending_confirm',
						title: sanitizeCardText(
							details.proposalTitle ??
								`换个画法重画「${workAssetLabel(ctx.project, ctx.workId, details.assetId)}」`,
						),
						summary: sanitizeCardText(
							details.proposalSummary ?? details.feedback,
						),
						fields: details.proposalFields,
						assetIds: [details.assetId],
						...(proposalId
							? {
									actions: [
										{
											id: 'desensitize_confirm',
											label: '换画法重画',
											kind: 'danger',
											actionType: 'desensitize_confirm',
											payload: {
												proposalId,
												assetId: details.assetId,
											},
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
							: {}),
					}
				}

				const passed = details.verdict === 'pass'
				const failedText = args.failedChecks
					.map((check) => CHECK_LABELS[check])
					.join('、')
				return {
					kind: 'review',
					status: passed ? 'success' : 'warning',
					title: passed ? '美术验收通过' : '美术验收驳回',
					summary: passed
						? details.awaitingChoice
							? '造型候选已通过验收，等待创作者选择。'
							: `资产「${details.assetLabel ?? workAssetLabel(ctx.project, ctx.workId, details.assetId)}」版本已通过审核并正式采用。`
						: details.placeholderGenerated
							? `版本已驳回且重试耗尽，已生成占位图并标记资产为「需要处理」。`
							: `版本已驳回：${sanitizeCardText(details.feedback)}`,
					assetIds: [details.assetId],
					...(details.versionId ? { candidateIds: [details.versionId] } : {}),
					fields: [
						{
							label: '资产',
							value:
								details.assetLabel ??
								workAssetLabel(ctx.project, ctx.workId, details.assetId),
						},
						...(details.versionId
							? [
									{
										label: '验收版本',
										value: assetCandidateDisplayLabel(
											ctx.project,
											ctx.workId,
											details.assetId,
											details.versionId,
										),
									},
								]
							: []),
						{
							label: '验收意见',
							value: sanitizeCardText(
								details.feedback || (passed ? '符合标准' : '需重绘'),
							),
						},
						...(failedText
							? [{ label: '未通过项', value: sanitizeCardText(failedText) }]
							: []),
					],
				}
			},
		},
	)
	return artInspect
}
