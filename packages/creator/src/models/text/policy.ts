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
