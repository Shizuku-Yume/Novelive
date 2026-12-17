import type { SessionDeltaEvent } from '../contract/sessions'
import {
	CREW_ROLES,
	type CrewRole,
	type SessionStatus,
} from '../domain/project'
import type { UiCard } from './presentation'

export type RoleSummaryStatus =
	| 'idle'
	| 'running'
	| 'waiting_confirm'
	| 'error'
	| 'interrupted'

export interface RoleSummarySnapshot {
	role: CrewRole
	status: RoleSummaryStatus
	activeSessionId: string | null
	activeCount: number
	pendingConfirmCount: number
	detail?: string
}

export interface GlobalCrewSummaryEvent {
	workId: string
	roles: Record<CrewRole, RoleSummarySnapshot>
	updatedAt: number
}

export interface SessionDeltaPayload {
	sessionId: string
	workId: string
	role: CrewRole
	textDelta?: string
	recovery?: SessionDeltaEvent['payload']['recovery']
	/**
	 * 助手正文片段在此 delta 收尾（消息开始/结束、工具调用开始、中止、出错、
	 * 回合完成时由产生端置位）。合帧保留该标记，出口据此冲刷按字符类暂存的
	 * 尾部片段；entrySeq/status 等标量可被并入同帧，不能替代本边界。
	 */
	textEnd?: boolean
	thinkingDurationMs?: number
	cards?: UiCard[]
	status?: SessionStatus
	entrySeq?: number
	done?: boolean
	updatedAt: number
}

export interface StreamBusOptions {
	summaryIntervalMs?: number
	deltaIntervalMs?: number
	now?: () => number
}

export function createEmptyRoleSummaries(): Record<
	CrewRole,
	RoleSummarySnapshot
> {
	const summaries = {} as Record<CrewRole, RoleSummarySnapshot>
	for (const role of CREW_ROLES) {
		summaries[role] = {
			role,
			status: 'idle',
			activeSessionId: null,
			activeCount: 0,
			pendingConfirmCount: 0,
		}
	}
	return summaries
}

type SummaryListener = (event: GlobalCrewSummaryEvent) => void
type SessionListener = (delta: SessionDeltaPayload) => void
type Timer = NodeJS.Timeout

function mergeTextDelta(
	base: string | undefined,
	incoming: string | undefined,
): string | undefined {
	if (base === undefined) {
		return incoming
	}
	if (incoming === undefined) {
		return base
	}
	return base + incoming
}

function mergeCards(
	base: UiCard[] | undefined,
	incoming: UiCard[] | undefined,
): UiCard[] | undefined {
	if (base === undefined) {
		return incoming
	}
	if (incoming === undefined) {
		return base
	}
	return [...base, ...incoming]
}

function mergeSessionDelta(
	pending: SessionDeltaPayload,
	incoming: SessionDeltaPayload,
): SessionDeltaPayload {
	return {
		sessionId: pending.sessionId,
		workId: incoming.workId,
		role: incoming.role,
		textDelta: mergeTextDelta(pending.textDelta, incoming.textDelta),
		textEnd: pending.textEnd === true || incoming.textEnd === true || undefined,
		thinkingDurationMs:
			incoming.thinkingDurationMs ?? pending.thinkingDurationMs,
		cards: mergeCards(pending.cards, incoming.cards),
		status: incoming.status ?? pending.status,
		entrySeq: incoming.entrySeq ?? pending.entrySeq,
		done: incoming.done ?? pending.done,
		updatedAt: incoming.updatedAt,
	}
}

export class CrewStreamBus {
	private readonly summaryIntervalMs: number
	private readonly deltaIntervalMs: number
	private readonly now: () => number

	private readonly summaryListeners = new Set<SummaryListener>()
	private readonly sessionListeners = new Map<string, Set<SessionListener>>()

	private readonly pendingSummaries = new Map<
		string,
		Record<CrewRole, RoleSummarySnapshot>
	>()
	private summaryTimer: Timer | null = null

	private readonly pendingSessionDeltas = new Map<string, SessionDeltaPayload>()
	private readonly sessionTimers = new Map<string, Timer>()

	private disposed = false

	constructor(options: StreamBusOptions = {}) {
		this.summaryIntervalMs = options.summaryIntervalMs ?? 200
		this.deltaIntervalMs = options.deltaIntervalMs ?? 50
		this.now = options.now ?? (() => Date.now())
	}

	subscribeSummary(listener: SummaryListener): () => void {
		if (this.disposed) {
			return () => {}
		}
		this.summaryListeners.add(listener)
		return () => {
			this.summaryListeners.delete(listener)
		}
	}

	subscribeSession(sessionId: string, listener: SessionListener): () => void {
		if (this.disposed) {
			return () => {}
		}
		let listeners = this.sessionListeners.get(sessionId)
		if (!listeners) {
			listeners = new Set()
			this.sessionListeners.set(sessionId, listeners)
		}
		listeners.add(listener)
		let active = true
		return () => {
			if (!active) {
				return
			}
			active = false
			const current = this.sessionListeners.get(sessionId)
			if (!current) {
				return
			}
			current.delete(listener)
			if (current.size === 0) {
				this.sessionListeners.delete(sessionId)
				this.clearSessionPending(sessionId)
			}
		}
	}

	hasSessionSubscribers(sessionId: string): boolean {
		const listeners = this.sessionListeners.get(sessionId)
		return listeners !== undefined && listeners.size > 0
	}

	getSubscribedSessionIds(): string[] {
		return [...this.sessionListeners.keys()]
	}

	publishRoleSummary(
		workId: string,
		roles: Record<CrewRole, RoleSummarySnapshot>,
	): void {
		if (this.disposed) {
			return
		}
		this.pendingSummaries.set(workId, roles)
		if (this.summaryTimer === null) {
			this.summaryTimer = setTimeout(() => {
				this.summaryTimer = null
				this.flushSummaries()
			}, this.summaryIntervalMs)
		}
	}

	publishSessionDelta(delta: SessionDeltaPayload): void {
		if (this.disposed) {
			return
		}
		if (!this.hasSessionSubscribers(delta.sessionId)) {
			return
		}
		const pending = this.pendingSessionDeltas.get(delta.sessionId)
		if (delta.recovery) {
			const timer = this.sessionTimers.get(delta.sessionId)
			if (timer !== undefined) clearTimeout(timer)
			this.sessionTimers.delete(delta.sessionId)
			if (delta.recovery.state === 'retrying') {
				// Discard buffered fragments from the failed attempt.
				this.pendingSessionDeltas.delete(delta.sessionId)
			} else {
				this.flushSessionDelta(delta.sessionId)
			}
			this.pendingSessionDeltas.set(delta.sessionId, delta)
			this.flushSessionDelta(delta.sessionId)
			return
		}
		if (
			pending &&
			(pending.textEnd === true || pending.done === true) &&
			delta.textDelta !== undefined
		) {
			// 边界之后的正文属于新的文本段，不能与已收尾的正文合帧，
			// 否则订阅端会把边界前暂存的尾部片段错拼到这段文本前。
			const timer = this.sessionTimers.get(delta.sessionId)
			if (timer !== undefined) {
				clearTimeout(timer)
				this.sessionTimers.delete(delta.sessionId)
			}
			this.flushSessionDelta(delta.sessionId)
			this.pendingSessionDeltas.set(delta.sessionId, { ...delta })
			this.sessionTimers.set(
				delta.sessionId,
				setTimeout(() => {
					this.sessionTimers.delete(delta.sessionId)
					this.flushSessionDelta(delta.sessionId)
				}, this.deltaIntervalMs),
			)
			return
		}
		if (pending) {
			this.pendingSessionDeltas.set(
				delta.sessionId,
				mergeSessionDelta(pending, delta),
			)
		} else {
			this.pendingSessionDeltas.set(delta.sessionId, { ...delta })
			this.sessionTimers.set(
				delta.sessionId,
				setTimeout(() => {
					this.sessionTimers.delete(delta.sessionId)
					this.flushSessionDelta(delta.sessionId)
				}, this.deltaIntervalMs),
			)
		}
	}

	flushNow(): void {
		if (this.summaryTimer !== null) {
			clearTimeout(this.summaryTimer)
			this.summaryTimer = null
		}
		this.flushSummaries()
		for (const sessionId of [...this.pendingSessionDeltas.keys()]) {
			const timer = this.sessionTimers.get(sessionId)
			if (timer !== undefined) {
				clearTimeout(timer)
				this.sessionTimers.delete(sessionId)
			}
			this.flushSessionDelta(sessionId)
		}
	}

	dispose(): void {
		if (this.disposed) {
			return
		}
		this.disposed = true
		if (this.summaryTimer !== null) {
			clearTimeout(this.summaryTimer)
			this.summaryTimer = null
		}
		for (const timer of this.sessionTimers.values()) {
			clearTimeout(timer)
		}
		this.sessionTimers.clear()
		this.pendingSummaries.clear()
		this.pendingSessionDeltas.clear()
		this.summaryListeners.clear()
		this.sessionListeners.clear()
	}

	private clearSessionPending(sessionId: string): void {
		const timer = this.sessionTimers.get(sessionId)
		if (timer !== undefined) {
			clearTimeout(timer)
			this.sessionTimers.delete(sessionId)
		}
		this.pendingSessionDeltas.delete(sessionId)
	}

	private flushSummaries(): void {
		if (this.pendingSummaries.size === 0) {
			return
		}
		const entries = [...this.pendingSummaries.entries()]
		this.pendingSummaries.clear()
		for (const [workId, roles] of entries) {
			const event: GlobalCrewSummaryEvent = {
				workId,
				roles,
				updatedAt: this.now(),
			}
			for (const listener of this.summaryListeners) {
				try {
					listener(event)
				} catch {
					// Listener errors must not disrupt other subscribers.
				}
			}
		}
	}

	private flushSessionDelta(sessionId: string): void {
		const pending = this.pendingSessionDeltas.get(sessionId)
		if (!pending) {
			return
		}
		this.pendingSessionDeltas.delete(sessionId)
		const listeners = this.sessionListeners.get(sessionId)
		if (!listeners || listeners.size === 0) {
			return
		}
		for (const listener of listeners) {
			try {
				listener(pending)
			} catch {
				// Listener errors must not disrupt other subscribers.
			}
		}
	}
}
