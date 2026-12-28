import { randomUUID } from 'node:crypto'
import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type CrewTool,
	crewToolDisplayLabel,
	defineCrewTool,
	persistUiCard,
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../agent-runtime'
import {
	actionKindDisplayLabel,
	chapterDisplayLabel,
	createDisplayTextResolver,
	paragraphDisplayLabel,
	proposalTargetDisplayLabel,
	sceneDisplayLabel,
	volumeDisplayLabel,
	workAssetLabel,
} from '../../domain/assets'
import {
	CREW_ROLES,
	type CrewRole,
	type DomainProject,
	type MessageFocus,
	type MessageFocusKind,
	PROPOSAL_TARGET_KINDS,
	type ProposalRecord,
	type SessionRecord,
} from '../../domain/project'
import {
	dispatchScopeLabel,
	freezeLegacy,
	planDispatch,
} from '../../domain/rework'

export interface CrewSyncToolsContext {
	project: DomainProject
	workId: string
	volumeId: string
	role: CrewRole
	sessionId: string
}

const ROLE_LABELS: Record<CrewRole, string> = {
	producer: '总控制片',
	archivist: '资料整理员',
	writer: '总编剧',
	reviewer: '审校编辑',
	director: '分镜导演',
	painter: '原画师',
	art_supervisor: '美术总监',
}

const DOWNSTREAM_ACTION_LABELS: Record<string, string> = {
	restage_chapter: '重排章节舞台调度',
	redraw_chapter_assets: '重绘章节关联美术资产',
	redraw_character_sprites: '重绘角色立绘及差分',
	re_review_chapter: '重新审校章节剧本',
}

const TARGET_KIND_LABELS: Record<
	(typeof PROPOSAL_TARGET_KINDS)[number],
	string
> = {
	work: '作品',
	chapter: '章节',
	asset: '美术资产',
	bible: '设定集',
	workflow: '工作流',
	rule: '规则配置',
}

/** 提案目标类型 → 同步条目 focus.kind；无对应类型时以 custom 承载原始编号。 */
const PROPOSAL_TARGET_FOCUS_KINDS: Record<
	(typeof PROPOSAL_TARGET_KINDS)[number],
	MessageFocusKind
> = {
	work: 'custom',
	chapter: 'chapter',
	asset: 'asset',
	bible: 'custom',
	workflow: 'custom',
	rule: 'rule',
}

/** 含中日韩文字即视为已翻译的创作者可见文案（与 presentation 的错误兜底口径一致）。 */
const CJK_TEXT_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/u

/** 只剥离流程指令和内部流程用语，不把「建议」或「步骤」本身视为指令。 */
const SYNC_NARRATION_MACHINERY_RE = /确认卡|提案卡|目录卡|门禁|闸口/u
const SYNC_NARRATION_ROLE_ORDER_RE =
	/(?:请|建议|需要|需由?|应由?|交由|交给|等待|通知)(?:后续|随后)?\s*(?:总控制片|制片|编剧|导演|画师|审稿|美术监修|监修|资料员|系统|主控|总控|调度器|producer|director|system)(?![a-z])/iu
const SYNC_NARRATION_CONTROL_ORDER_RE =
	/(?:展示|弹出|打开|发起|关闭)[^，。；！？\n]*卡片|(?:请|务必|建议|需要)(?:调用|运行|执行)[^，。；！？\n]*工具/u

function isSyncMetaClause(clause: string): boolean {
	return (
		SYNC_NARRATION_MACHINERY_RE.test(clause) ||
		SYNC_NARRATION_ROLE_ORDER_RE.test(clause) ||
		SYNC_NARRATION_CONTROL_ORDER_RE.test(clause) ||
		(clause.match(/\b[a-z]+(?:_[a-z]+)+\b/gu)?.some(crewToolDisplayLabel) ??
			false)
	)
}

/** 逐句过滤；没有可展示的内容时，使用字段各自的中性文案。 */
function sanitizeSyncNarration(text: string, fallback: string): string {
	const trimmed = text.trim()
	if (trimmed.length === 0) return fallback
	const segments = trimmed.split(/([，。；、！？!?;\n]+)/u)
	const kept: string[] = []
	for (let i = 0; i < segments.length; i += 2) {
		const clause = segments[i]
		if (clause && !isSyncMetaClause(clause)) {
			kept.push(`${clause}${segments[i + 1] ?? ''}`)
		}
	}
	const result = kept
		.join('')
		.replace(/[，；：、\s]+$/u, '')
		.trim()
	return result.length > 0 ? result : fallback
}

const FOCUS_KINDS = [
	'chapter',
	'scene',
	'sentence',
	'paragraph',
	'asset',
	'character',
	'location',
	'cg',
	'style',
	'glossary',
	'timeline',
	'relation',
	'foreshadowing',
	'rule',
	'custom',
] as const satisfies readonly MessageFocusKind[]

export function roleDisplayName(role: CrewRole): string {
	return ROLE_LABELS[role]
}

export function findOrCreateProducerSession(
	project: DomainProject,
	workId: string,
	now?: number,
): SessionRecord {
	const existing = project.store.findSessionByAnchor(
		workId,
		'producer',
		'work',
		workId,
	)
	if (existing) {
		return existing
	}
	return project.store.createSession({
		workId,
		role: 'producer',
		anchorKind: 'work',
		anchorId: workId,
		title: '总控制片',
		status: 'idle',
		origin: 'producer',
		...(now !== undefined ? { now } : {}),
	})
}

const syncReportSchema = obj({
	summary: str({ minLength: 1, pattern: '\\S' }),
	focusKind: opt(oneOf(FOCUS_KINDS)),
	focusId: opt(str({ minLength: 1 })),
	focusLabel: opt(str()),
	chapterId: opt(str({ minLength: 1 })),
	assetId: opt(str({ minLength: 1 })),
	changedTargets: opt(arr(str({ minLength: 1 }))),
})

type SyncReportArgs = Static<typeof syncReportSchema>

interface SyncReportDetails {
	producerSessionId?: string
	entryIds: string[]
	actorRole: CrewRole
	summary: string
	changedTargets: string[]
	focusLabel?: string
}

const downstreamFields = {
	actionKind: str({ minLength: 1 }),
	targetKind: oneOf(PROPOSAL_TARGET_KINDS),
	targetId: str({ minLength: 1 }),
	title: opt(str({ minLength: 1 })),
	reason: str({ minLength: 1, pattern: '\\S' }),
	affectedTargets: opt(arr(str({ minLength: 1 }))),
	targetRole: opt(oneOf(CREW_ROLES)),
}
const proposeDownstreamSchema = obj(downstreamFields)
const reviewActions = ['restage_chapter', 'redraw_chapter_assets'] as const
const reviewDownstreamSchema = obj({
	...downstreamFields,
	actionKind: oneOf(reviewActions),
	targetKind: oneOf(['chapter']),
})

type ProposeDownstreamArgs = Static<typeof proposeDownstreamSchema>

interface ProposeDownstreamDetails {
	proposal: ProposalRecord
	producerSessionId: string
	title: string
	summary: string
	fields: UiCardField[]
}

/**
 * 汇报/提案中不带类型的对象编号 → 中文展示名。章节、卷、段落、场景按编号
 * 规则解析，其余一律按资产键处理；任何情况下都不把原始编号透出给创作者。
 */
function syncTargetDisplayLabel(
	project: DomainProject,
	workId: string,
	targetId: string,
): string {
	const trimmed = targetId.trim()
	if (/^ch\d+$/u.test(trimmed)) {
		return chapterDisplayLabel(project, workId, trimmed)
	}
	if (/^(?:v\d+|vol-?\d+)$/u.test(trimmed)) {
		return volumeDisplayLabel(trimmed)
	}
	if (/^p\d+$/u.test(trimmed)) {
		return paragraphDisplayLabel(trimmed)
	}
	if (/^sc\d+$/u.test(trimmed)) {
		return sceneDisplayLabel(trimmed)
	}
	if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(trimmed)) {
		return '对应对象'
	}
	return workAssetLabel(project, workId, trimmed)
}

export function buildPendingProposalCard(
	proposalId: string,
	title: string,
	summary: string,
	fields: UiCardField[],
): UiCard {
	return {
		cardId: proposalId,
		kind: 'proposal',
		status: 'pending_confirm',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
		fields: fields.map((field) => ({
			label: field.label,
			value: sanitizeCardText(field.value),
		})),
		actions: [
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
}

export function createCrewSyncTools(ctx: CrewSyncToolsContext): CrewTool[] {
	/** 模型产出文本 → 展示文本：翻译残留的内部编号（`createDisplayTextResolver` 兜底）。 */
	const resolveDisplayText = (text: string): string =>
		createDisplayTextResolver(ctx.project, ctx.workId)(text)

	/** 工具结果错误文案 → 卡片摘要：只透出中文，英文/内部编号一律回退兜底文案。 */
	const errorSummary = <TDetails>(
		result: AgentToolResult<TDetails> | undefined,
		fallback: string,
	): string => {
		const text =
			result?.content[0]?.type === 'text' ? result.content[0].text.trim() : ''
		return sanitizeCardText(
			CJK_TEXT_RE.test(text) ? resolveDisplayText(text) : fallback,
		)
	}

	function readableSummary(input: string) {
		const text = input?.trim()
		if (!text || sanitizeCardText(text) !== text) return
		return sanitizeSyncNarration(resolveDisplayText(text), '')
	}

	function linkToProducer(
		kind: 'report' | 'proposal',
		producer: SessionRecord,
		summary: string,
	) {
		return {
			kind,
			from: { role: ctx.role, sessionId: ctx.sessionId },
			to: { role: producer.role, sessionId: producer.sessionId },
			summary,
		}
	}
	const crewSyncReport = defineCrewTool<
		typeof syncReportSchema,
		SyncReportDetails
	>({
		name: 'crew_sync_report',
		label: '同步进展汇报',
		description:
			'向总控制片汇报当前角色已完成的局部修改或检查结论，不直接改动其他角色的产物。',
		parameters: syncReportSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: SyncReportArgs, signal) {
			const cleanSummary = readableSummary(params.summary)
			if (!cleanSummary) {
				const summary = '本次汇报未提供可展示的进展摘要。'
				return {
					isError: true,
					content: [{ type: 'text', text: summary }],
					details: {
						summary,
						actorRole: ctx.role,
						entryIds: [],
						changedTargets: [],
					},
				}
			}
			const cleanFocusLabel = params.focusLabel
				? sanitizeSyncNarration(
						resolveDisplayText(sanitizeCardText(params.focusLabel)),
						'',
					)
				: undefined
			const producerSession = findOrCreateProducerSession(
				ctx.project,
				ctx.workId,
			)
			const focus: MessageFocus | undefined =
				params.focusKind && params.focusId
					? {
							kind: params.focusKind,
							id: params.focusId,
							...(cleanFocusLabel ? { label: cleanFocusLabel } : {}),
							...(params.chapterId ? { chapterId: params.chapterId } : {}),
							...(params.assetId ? { assetId: params.assetId } : {}),
						}
					: params.chapterId
						? {
								kind: 'chapter',
								id: params.chapterId,
								chapterId: params.chapterId,
								...(cleanFocusLabel ? { label: cleanFocusLabel } : {}),
							}
						: params.assetId
							? {
									kind: 'asset',
									id: params.assetId,
									assetId: params.assetId,
									...(cleanFocusLabel ? { label: cleanFocusLabel } : {}),
								}
							: undefined

			const changedTargets = params.changedTargets ?? []
			const changedTargetLabels = changedTargets.map((targetId) =>
				syncTargetDisplayLabel(ctx.project, ctx.workId, targetId),
			)
			signal?.throwIfAborted()
			const entries = ctx.project.store.emitSyncEntry({
				sourceSessionId: ctx.sessionId,
				workId: ctx.workId,
				sessionId: producerSession.sessionId,
				actor: ctx.role,
				focus: {
					...(focus ?? { kind: 'custom' as const, id: ctx.sessionId }),
					metadata: {
						...(focus?.metadata ?? {}),
						sourceSessionId: ctx.sessionId,
						...(changedTargets.length > 0 ? { changedTargets } : {}),
					},
				},
				summary: {
					kind: 'crew_sync_report',
					handoff: linkToProducer('report', producerSession, cleanSummary),
					actorRole: ctx.role,
					summary: cleanSummary,
					changedTargets: changedTargetLabels,
				},
			})

			return {
				content: [
					{
						type: 'text',
						text: `已向总控制片同步「${roleDisplayName(ctx.role)}」的变更摘要：${cleanSummary}`,
					},
				],
				details: {
					producerSessionId: producerSession.sessionId,
					entryIds: entries.map((entry) => entry.entryId),
					actorRole: ctx.role,
					summary: cleanSummary,
					changedTargets,
					...(cleanFocusLabel ? { focusLabel: cleanFocusLabel } : {}),
				},
			}
		},
		present(args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'sync_notice',
					status: 'error',
					title: '同步汇报失败',
					summary: errorSummary(result, '向总控制片发送同步通知时发生异常。'),
				}
			}
			if (!result?.details) {
				const runningSummary = args.summary
					? sanitizeSyncNarration(
							resolveDisplayText(sanitizeCardText(args.summary)),
							'正在向创作者同步进展…',
						)
					: '正在向创作者同步进展…'
				return {
					kind: 'sync_notice',
					status: 'running',
					title: '正在同步角色进展',
					summary: runningSummary,
				}
			}
			const { details } = result
			const fields: UiCardField[] = [
				{ label: '汇报角色', value: roleDisplayName(details.actorRole) },
				{ label: '变更摘要', value: sanitizeCardText(details.summary) },
			]
			if (details.focusLabel) {
				fields.push({
					label: '关联定位',
					value: sanitizeCardText(details.focusLabel),
				})
			}
			if (details.changedTargets.length > 0) {
				fields.push({
					label: '涉及对象',
					value: details.changedTargets
						.map((targetId) =>
							syncTargetDisplayLabel(ctx.project, ctx.workId, targetId),
						)
						.join('、'),
				})
			}
			return {
				kind: 'sync_notice',
				status: 'success',
				title: `${roleDisplayName(details.actorRole)}已同步进展`,
				summary: sanitizeCardText(details.summary),
				fields,
				badges: [roleDisplayName(details.actorRole), '已同步'],
			}
		},
	})

	const crewProposeDownstream = defineCrewTool<
		typeof proposeDownstreamSchema | typeof reviewDownstreamSchema,
		ProposeDownstreamDetails
	>({
		name: 'crew_propose_downstream',
		label: '提请下游重跑确认',
		description:
			'当当前修改影响其他角色负责的下游内容时，向总控制片提交持久化确认提案卡片，由创作者确认后再调度执行。',
		parameters:
			ctx.role === 'reviewer'
				? reviewDownstreamSchema
				: proposeDownstreamSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: ProposeDownstreamArgs, signal) {
			const cleanReason = readableSummary(params.reason)
			if (!cleanReason) throw new Error('请填写创作者可读的提请原因。')
			if (ctx.role === 'reviewer') {
				const session = ctx.project.store.getSession(ctx.sessionId)
				if (
					params.targetKind !== 'chapter' ||
					session?.anchorKind !== 'chapter' ||
					session.anchorId !== params.targetId ||
					!reviewActions.some((action) => action === params.actionKind)
				)
					throw new Error('审稿只能提请重排当前章的舞台或重画本章关联的图片。')
			} else if (CJK_TEXT_RE.test(params.actionKind)) {
				throw new Error('actionKind 请填写动作编号，不要填写动作描述。')
			}
			const actionLabel =
				DOWNSTREAM_ACTION_LABELS[params.actionKind] ??
				actionKindDisplayLabel(params.actionKind)
			const title = params.title
				? sanitizeSyncNarration(
						resolveDisplayText(sanitizeCardText(params.title)),
						`提请${actionLabel}`,
					)
				: `提请${actionLabel}`
			const targetKindLabel = TARGET_KIND_LABELS[params.targetKind]
			const targetLabel = proposalTargetDisplayLabel(
				ctx.project,
				ctx.workId,
				params.targetKind,
				params.targetId,
			)
			const { affectedTargets, fields, producerSession, proposal } =
				ctx.project.store.runInTransaction(() => {
					const plan = planDispatch(ctx.project, {
						workId: ctx.workId,
						actionKind: params.actionKind,
						targetKind: params.targetKind,
						targetId: params.targetId,
						reason: cleanReason,
						payload: { affectedTargets: params.affectedTargets },
					})
					const affectedTargets = plan
						? plan.frozenTargets.map((t) => t.targetId)
						: (params.affectedTargets ?? [])

					const fields: UiCardField[] = [
						{ label: '发起角色', value: roleDisplayName(ctx.role) },
						{ label: '下游动作', value: actionLabel },
						{
							label: '目标对象',
							value: `${targetKindLabel}：${targetLabel}`,
						},
						{ label: '提请原因', value: cleanReason },
					]
					if (params.targetRole) {
						fields.push({
							label: '目标角色',
							value: roleDisplayName(params.targetRole),
						})
					}
					if (affectedTargets.length > 0) {
						fields.push({
							label: '影响范围',
							value: plan
								? dispatchScopeLabel(ctx.project, plan)
								: affectedTargets
										.map((targetId) =>
											syncTargetDisplayLabel(ctx.project, ctx.workId, targetId),
										)
										.join('、'),
						})
					}

					const producerSession = findOrCreateProducerSession(
						ctx.project,
						ctx.workId,
					)
					const targetRevision =
						ctx.project.store.getTargetRevision(
							ctx.workId,
							params.targetKind,
							params.targetId,
						) ?? 1

					const proposalId = randomUUID()
					const card = buildPendingProposalCard(
						proposalId,
						title,
						cleanReason,
						fields,
					)
					signal?.throwIfAborted()
					const cardEntry = persistUiCard(
						ctx.project,
						producerSession.sessionId,
						card,
						{ actor: 'assistant', sourceSessionId: ctx.sessionId },
					)
					const pending = ctx.project.store.createProposal({
						proposalId,
						workId: ctx.workId,
						sessionId: producerSession.sessionId,
						entryId: cardEntry.entryId,
						actionKind: params.actionKind,
						status: 'pending',
						targetKind: params.targetKind,
						targetId: params.targetId,
						targetRevision,
						summary: {
							title,
							summary: cleanReason,
							fields,
							payload: {
								requestedByRole: ctx.role,
								sourceSessionId: ctx.sessionId,
								...(params.targetRole ? { targetRole: params.targetRole } : {}),
								affectedTargets,
							},
						},
					})
					if (plan) freezeLegacy(ctx.project, proposalId, plan)
					ctx.project.store.updateSessionStatus(
						producerSession.sessionId,
						'waiting_confirm',
					)
					return { affectedTargets, fields, producerSession, proposal: pending }
				})
			signal?.throwIfAborted()
			ctx.project.store.emitSyncEntry({
				sourceSessionId: ctx.sessionId,
				workId: ctx.workId,
				sessionId: producerSession.sessionId,
				actor: ctx.role,
				summary: {
					kind: 'downstream_proposal',
					handoff: linkToProducer('proposal', producerSession, cleanReason),
					reason: cleanReason,
				},
				focus: {
					kind: PROPOSAL_TARGET_FOCUS_KINDS[params.targetKind],
					id: params.targetId,
					label: targetLabel,
					metadata: {
						proposalId: proposal.proposalId,
						actionKind: params.actionKind,
						targetKind: params.targetKind,
						...(affectedTargets.length > 0 ? { affectedTargets } : {}),
					},
				},
			})

			return {
				content: [
					{
						type: 'text',
						text: `已向总控制片提交确认提案「${title}」，等待创作者确认后调度下游。`,
					},
				],
				details: {
					proposal,
					producerSessionId: producerSession.sessionId,
					title,
					summary: cleanReason,
					fields,
				},
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'proposal',
					status: 'error',
					title: '提请下游重跑失败',
					summary: errorSummary(result, '创建下游确认提案时发生异常。'),
				}
			}
			if (!result?.details) {
				return {
					kind: 'proposal',
					status: 'running',
					title: '正在提交下游调度提案',
					summary: '正在整理影响范围与提请内容…',
				}
			}
			return buildPendingProposalCard(
				result.details.proposal.proposalId,
				result.details.title,
				result.details.summary,
				result.details.fields,
			)
		},
	})

	return [crewSyncReport, crewProposeDownstream] as CrewTool[]
}
