import type { RetryOwner, TextModelErrorCode } from './errors.js'

/** Capabilities a model connection can be probed for and a role can require. */
export type ModelCapability =
	| 'forced_tool'
	| 'strict_schema'
	| 'vision'
	| 'cancel'

export type CapabilityCheck = {
	supported: boolean
	errorCode?: TextModelErrorCode
	detail?: string
}

export type TextCapabilities = Partial<Record<ModelCapability, CapabilityCheck>>

export interface RunPolicy {
	/** End-to-end wall-clock deadline in ms across all turns and retries. */
	deadlineMs?: number
	/** Per-request stream idle timeout in ms (watchdog). */
	idleMs?: number
	/** Caller cancellation signal. */
	signal?: AbortSignal
	/** Layer that owns retries for this execution; defaults to `'transport'`. */
	retryOwner?: RetryOwner
	/** End-to-end retry cap shared across layers; defaults to `2`. */
	maxRetries?: number
	/** Optional output-token ceiling. */
	maxOutputTokens?: number
	/** Known connection capability overrides (e.g. `{ forced_tool: false }` for relays). */
	capabilities?: Partial<Record<ModelCapability, boolean>>
}

export type AttemptRecord = {
	attempt: number
	owner: RetryOwner
	startedAt: number
	errorCode?: string
	reason?: string
}

export type RunErrorClassification = {
	code: TextModelErrorCode | 'unknown'
	retryable: boolean
	timedOut: boolean
	cancelled: boolean
	policyBlocked: boolean
	message: string
}

export interface RunExecution {
	readonly policy: Readonly<RunPolicy>
	/** Unified abort signal combining caller cancellation and end-to-end deadline. */
	readonly signal: AbortSignal
	readonly startedAt: number
	readonly deadlineAt: number | undefined
	readonly retryOwner: RetryOwner
	readonly maxRetries: number
	retriesUsed(): number
	remainingRetries(): number
	timedOut(): boolean
	cancelled(): boolean
	isExpired(): boolean
	remainingMs(): number | undefined
	attempts(): readonly AttemptRecord[]
	recordAttempt(
		owner: RetryOwner,
		info?: { errorCode?: string; reason?: string },
	): AttemptRecord
	canRetry(owner: RetryOwner, retryable?: boolean): boolean
	consumeRetry(
		owner: RetryOwner,
		info?: { errorCode?: string; reason?: string },
	): number | null
	absorbRetries(count: number, owner: RetryOwner, reason?: string): void
	dispose(): void
}

const deadlineAbortReason = Symbol('novelive.run_policy.deadline')

export function isDeadlineAbortReason(reason: unknown): boolean {
	return reason === deadlineAbortReason
}

export function createRunExecution(
	policy: RunPolicy = {},
	now: () => number = Date.now,
): RunExecution {
	const startedAt = now()
	const deadlineAt =
		policy.deadlineMs !== undefined && Number.isFinite(policy.deadlineMs)
			? startedAt + Math.max(0, policy.deadlineMs)
			: undefined
	const retryOwner: RetryOwner = policy.retryOwner ?? 'transport'
	const maxRetries = Math.max(0, policy.maxRetries ?? 2)

	const deadlineController =
		deadlineAt !== undefined ? new AbortController() : undefined
	let timer: ReturnType<typeof setTimeout> | undefined
	let deadlineTriggered = false

	if (deadlineController && deadlineAt !== undefined) {
		const delay = Math.max(0, deadlineAt - now())
		if (delay === 0) {
			deadlineTriggered = true
			deadlineController.abort(deadlineAbortReason)
		} else {
			timer = setTimeout(() => {
				deadlineTriggered = true
				deadlineController.abort(deadlineAbortReason)
			}, delay)
			timer.unref?.()
		}
	}

	const signal: AbortSignal =
		policy.signal && deadlineController
			? AbortSignal.any([policy.signal, deadlineController.signal])
			: (policy.signal ??
				deadlineController?.signal ??
				new AbortController().signal)

	const history: AttemptRecord[] = []
	let retries = 0

	const timedOut = () =>
		deadlineTriggered ||
		(deadlineAt !== undefined && now() >= deadlineAt && !policy.signal?.aborted)

	const cancelled = () => Boolean(policy.signal?.aborted)

	const remainingMs = () => {
		if (deadlineAt === undefined) return undefined
		return Math.max(0, deadlineAt - now())
	}

	const isExpired = () => {
		const rem = remainingMs()
		return rem !== undefined && rem <= 0
	}

	const ownsRetry = (owner: RetryOwner) => {
		if (retryOwner === 'none' || owner === 'none') return false
		return retryOwner === owner
	}

	const canRetry = (owner: RetryOwner, retryable = true) => {
		if (!retryable) return false
		if (!ownsRetry(owner)) return false
		if (cancelled() || timedOut() || isExpired()) return false
		return retries < maxRetries
	}

	const recordAttempt = (
		owner: RetryOwner,
		info?: { errorCode?: string; reason?: string },
	): AttemptRecord => {
		const record: AttemptRecord = {
			attempt: history.length + 1,
			owner,
			startedAt: now(),
			...(info?.errorCode !== undefined ? { errorCode: info.errorCode } : {}),
			...(info?.reason !== undefined ? { reason: info.reason } : {}),
		}
		history.push(record)
		return record
	}

	return {
		policy,
		signal,
		startedAt,
		deadlineAt,
		retryOwner,
		maxRetries,
		retriesUsed: () => retries,
		remainingRetries: () => Math.max(0, maxRetries - retries),
		timedOut,
		cancelled,
		isExpired,
		remainingMs,
		attempts: () => history,
		recordAttempt,
		canRetry,
		consumeRetry(owner, info) {
			if (!canRetry(owner, true)) return null
			retries++
			recordAttempt(owner, info)
			return retries
		},
		absorbRetries(count, owner, reason) {
			const n = Math.max(0, Math.floor(count))
			if (n === 0) return
			retries += n
			recordAttempt(owner, { reason: reason ?? `absorbed ${n} retries` })
		},
		dispose() {
			if (timer !== undefined) {
				clearTimeout(timer)
				timer = undefined
			}
		},
	}
}
