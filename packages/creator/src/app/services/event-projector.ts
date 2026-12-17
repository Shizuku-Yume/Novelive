import {
	crewToolDisplayLabel,
	type GlobalCrewSummaryEvent,
	type SessionDeltaPayload,
	type UiCard,
} from '../../agent-runtime'
import type {
	CrewSummaryEvent,
	EventEnvelope,
	RoleSummaryDto,
	SessionDeltaEvent,
	StructuredRuntimeErrorDto,
} from '../../contract'
import type { FailureExecution } from '../../contract/refs'
import { ALL_CREW_TOOL_NAMES } from '../../crew'
import {
	CREW_ROLES,
	createDisplayTextResolver,
	type DomainProject,
} from '../../domain'
import { type AlertRequest, deliverAlerts } from '../../domain/alerts'
import { runningAction } from '../../domain/board'
import { sessionActivity, sessionIdentity } from './session-activity'

/**
 * 共用展示名净化选项：模型生成文本中出现的工具名一律投影为中文展示名，
 * 查不到展示名的内部词退回通用中文表述。实时与持久化 DTO 共用同一净化函数。
 */
export const CREW_TOOL_DISPLAY_OPTIONS = {
	toolNames: ALL_CREW_TOOL_NAMES,
	toolLabel: crewToolDisplayLabel,
} as const

type ErrorContext = {
	project: DomainProject
	workId: string
	sessionId: string
	executionId?: string
	taskId?: string
}
function failureExecution({
	project,
	workId,
	sessionId,
	executionId,
	taskId,
}: ErrorContext): FailureExecution | undefined {
	if (!executionId) return
	const request = project.database
		.prepare(
			'SELECT state, retry_approved_at FROM model_request WHERE execution_id=? AND target_id=? ORDER BY rowid DESC LIMIT 1',
		)
		.get(executionId, sessionId)
	return {
		workId,
		sessionId,
		executionId,
		taskId,
		resultUnknown: Boolean(
			request &&
				request.retry_approved_at === null &&
				request.state !== 'rejected' &&
				request.state !== 'delivered',
		),
	}
}

export function stripRawErrorFromCard(
	card: UiCard,
	ctx?: ErrorContext,
): UiCard {
	// 错误卡指向产生它的那次执行，而非重新打开会话时的最新一轮。
	const execution =
		card.kind === 'error' && card.error && ctx
			? failureExecution(ctx)
			: undefined
	const unknown =
		execution?.resultUnknown &&
		(card.error?.code === 'network_error' ||
			card.error?.code === 'request_timeout' ||
			card.error?.code === 'invalid_output' ||
			card.error?.code === 'service_unavailable' ||
			card.error?.code === 'rate_limited')
	const actions = card.actions?.map((action) => {
		if (!execution) return action
		const { workId, sessionId, executionId } = execution
		return {
			...action,
			...(unknown && action.actionType === 'retry'
				? {
						actionType: 'verify_delivery' as const,
						kind: 'secondary' as const,
						id: 'error_verify_delivery',
						label: '核对交付凭据',
					}
				: {}),
			payload: {
				...action.payload,
				workId,
				sessionId,
				executionId,
			},
		}
	})
	const sanitizedError: StructuredRuntimeErrorDto | undefined = card.error
		? {
				code: card.error.code,
				...(card.error.statusCode ? { statusCode: card.error.statusCode } : {}),
				...(card.error.operation ? { operation: card.error.operation } : {}),
				...(card.error.target ? { target: card.error.target } : {}),
				...(card.error.step ? { step: card.error.step } : {}),
				title: card.error.title,
				message: card.error.message,
				suggestion: card.error.suggestion,
				actions: card.error.actions.map((a) =>
					unknown && a === 'retry' ? 'verify_delivery' : a,
				),
				retryable: !unknown && card.error.retryable,
				...(execution ? { execution } : {}),
				...(card.error.diagnostic ? { diagnostic: card.error.diagnostic } : {}),
			}
		: undefined
	return {
		...(card.cardId !== undefined ? { cardId: card.cardId } : {}),
		kind: card.kind,
		status: card.status,
		title: card.title,
		summary: card.summary,
		...(card.change ? { change: card.change } : {}),
		...(card.fields ? { fields: card.fields } : {}),
		...(card.badges ? { badges: card.badges } : {}),
		...(card.assetIds ? { assetIds: card.assetIds } : {}),
		...(actions ? { actions } : {}),
		...(sanitizedError ? { error: sanitizedError } : {}),
	}
}

/** 卡片标题/摘要/字段值与内嵌错误文案统一过一遍展示名净化，兜底落库文案里残留的内部标识。 */
export function resolveCardDisplayText(
	card: UiCard,
	resolve: (text: string) => string,
): UiCard {
	return {
		...card,
		title: resolve(card.title),
		summary: resolve(card.summary),
		...(card.fields
			? {
					fields: card.fields.map((field) => ({
						...field,
						...(card.kind === 'member_card'
							? { label: resolve(field.label) }
							: {}),
						value: resolve(field.value),
					})),
				}
			: {}),
		...(card.error
			? {
					error: {
						...card.error,
						...(card.error.operation
							? { operation: resolve(card.error.operation) }
							: {}),
						...(card.error.target
							? { target: resolve(card.error.target) }
							: {}),
						...(card.error.step ? { step: resolve(card.error.step) } : {}),
						...(card.error.diagnostic?.draft
							? {
									diagnostic: {
										...card.error.diagnostic,
										draft: resolve(card.error.diagnostic.draft),
									},
								}
							: {}),
						title: resolve(card.error.title),
						message: resolve(card.error.message),
						suggestion: resolve(card.error.suggestion),
					},
				}
			: {}),
	}
}

export interface CrewEventProjectorOptions {
	publishEvent: (envelope: EventEnvelope) => void
	getOpenProject: (workId: string) => DomainProject | undefined
}

export interface CrewEventProjector {
	/** 各会话尚未拼完的内部标识尾部；下一个 textDelta 或正文收尾边界到达时再下发。 */
	readonly sessionDeltaTail: Map<string, string>
	publishWorkEvent(workId: string, event: EventEnvelope['event']): void
	publishSummaryEvent(event: GlobalCrewSummaryEvent): void
	publishSessionDeltaEvent(delta: SessionDeltaPayload): void
	publishAlert(workId: string, payload: AlertRequest): void
	clearSessionTail(sessionId: string): void
	clearAllTails(): void
}

export function createCrewEventProjector(
	options: CrewEventProjectorOptions,
): CrewEventProjector {
	const sessionDeltaTail = new Map<string, string>()

	function publishWorkEvent(
		workId: string,
		event: EventEnvelope['event'],
	): void {
		options.publishEvent({
			scope: 'work',
			scopeId: workId,
			seq: 0,
			at: new Date().toISOString(),
			event,
		})
	}

	function publishSummaryEvent(event: GlobalCrewSummaryEvent): void {
		const project = options.getOpenProject(event.workId)
		const resolve = project
			? createDisplayTextResolver(
					project,
					event.workId,
					CREW_TOOL_DISPLAY_OPTIONS,
				)
			: undefined
		const sessions = project?.store.listSessions(event.workId) ?? []
		const roles: RoleSummaryDto[] = CREW_ROLES.map((role) => {
			const summary = event.roles[role]
			const action =
				project &&
				summary.status === 'running' &&
				summary.activeSessionId &&
				runningAction(project, event.workId, summary.activeSessionId)
			return {
				...summary,
				...(action && resolve ? { detail: resolve(action) } : {}),
				activities:
					project && resolve
						? sessions
								.filter((s) => s.role === role)
								.map((s) => sessionActivity(project, s, resolve))
						: [],
			}
		})
		const payload: CrewSummaryEvent = {
			type: 'crew.summary',
			payload: {
				workId: event.workId,
				roles,
				updatedAt: event.updatedAt,
			},
		}
		publishWorkEvent(event.workId, payload)
	}

	function publishSessionDeltaEvent(delta: SessionDeltaPayload): void {
		const project = options.getOpenProject(delta.workId)
		const resolveDisplay = project
			? createDisplayTextResolver(
					project,
					delta.workId,
					CREW_TOOL_DISPLAY_OPTIONS,
				)
			: undefined
		const session = project?.store.getSession(delta.sessionId)
		const identity =
			project && session && resolveDisplay
				? sessionIdentity(project, session, resolveDisplay, delta.entrySeq)
				: undefined
		const cards = delta.cards?.map((card) => {
			const stripped = stripRawErrorFromCard(
				card,
				project && identity
					? {
							project,
							workId: delta.workId,
							sessionId: delta.sessionId,
							executionId: identity.executionId,
							taskId: identity.taskId,
						}
					: undefined,
			)
			return resolveDisplay
				? resolveCardDisplayText(stripped, resolveDisplay)
				: stripped
		})

		// 内部标识可能被拆到相邻 delta 里（如 source_ + read）。
		// 逐 delta 净化前先拼回上次保留的尾部，再把本轮末尾可能未拼完的
		// 标识前缀留下，待下一个 delta 或正文收尾边界到达后再下发；
		// 卡片穿插不清尾（工具卡可能插在正文流中间）。
		let textDelta = delta.textDelta
		if (delta.recovery?.state === 'retrying')
			sessionDeltaTail.delete(delta.sessionId)
		const pendingTail = sessionDeltaTail.get(delta.sessionId) ?? ''
		// 只有产生端显式标记的正文收尾（消息开始/结束、工具调用开始、中止、
		// 出错、回合完成）才能冲刷尾部；entrySeq/status 由合帧而来，可能是
		// 与正文无关的条目序号，不能当作文本边界，否则会把未拼完的标识片段
		// 原样下发。
		const closesTextRun = delta.textEnd === true
		if (textDelta !== undefined || pendingTail.length > 0) {
			const combined = pendingTail + (textDelta ?? '')
			let emit: string
			if (closesTextRun) {
				sessionDeltaTail.delete(delta.sessionId)
				emit = combined
			} else {
				const boundary = combined.search(/[0-9A-Za-z_/-]+$/)
				if (boundary >= 0) {
					emit = combined.slice(0, boundary)
					sessionDeltaTail.set(delta.sessionId, combined.slice(boundary))
				} else {
					emit = combined
					sessionDeltaTail.delete(delta.sessionId)
				}
			}
			const resolved = resolveDisplay ? resolveDisplay(emit) : emit
			textDelta = resolved.length > 0 ? resolved : undefined
		}

		const payload: SessionDeltaEvent = {
			type: 'session.delta',
			payload: {
				...(identity
					? {
							entryId: identity.entryId,
							origin: identity.origin,
							executorRole: identity.executorRole,
							focus: identity.focus,
							taskId: identity.taskId,
							executionId: identity.executionId,
							effectiveAt: identity.effectiveAt,
						}
					: {}),
				sessionId: delta.sessionId,
				workId: delta.workId,
				role: delta.role,
				...(textDelta !== undefined ? { textDelta } : {}),
				...(delta.recovery ? { recovery: delta.recovery } : {}),
				...(delta.thinkingDurationMs !== undefined
					? { thinkingDurationMs: delta.thinkingDurationMs }
					: {}),
				...(cards && cards.length > 0 ? { cards } : {}),
				...(delta.status !== undefined ? { status: delta.status } : {}),
				...(delta.entrySeq !== undefined ? { entrySeq: delta.entrySeq } : {}),
				...(delta.done !== undefined ? { done: delta.done } : {}),
				updatedAt: delta.updatedAt,
			},
		}
		publishWorkEvent(delta.workId, payload)
	}

	function publishAlert(workId: string, payload: AlertRequest): void {
		const project = options.getOpenProject(workId)
		if (!project) throw new Error('发送通知时找不到作品。')
		for (const delivery of deliverAlerts(project, workId, payload))
			publishWorkEvent(workId, { type: 'crew.alert', payload: delivery })
	}

	return {
		sessionDeltaTail,
		publishWorkEvent,
		publishSummaryEvent,
		publishSessionDeltaEvent,
		publishAlert,
		clearSessionTail(sessionId: string): void {
			sessionDeltaTail.delete(sessionId)
		},
		clearAllTails(): void {
			sessionDeltaTail.clear()
		},
	}
}
