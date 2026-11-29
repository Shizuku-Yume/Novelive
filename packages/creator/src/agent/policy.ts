import type { TextModelErrorCode } from '../models/text/index.js'

/**
 * Which orchestration layer owns automatic retries for a run:
 * - `transport`: `createTextStream` owns header + no-side-effect stream resends.
 * - `kernel`: `runAgent` owns whole-turn retries (for custom/raw streams).
 * - `scheduler`: `ChapterScheduler` owns persisted stage-boundary retries.
 * - `none`: no automatic retries (probes or caller-managed loops).
 */
export type RetryOwner = 'transport' | 'kernel' | 'scheduler' | 'none'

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

export type RunFallbackPolicy = {
	/** Fallback is only allowed when the operator explicitly opted in. */
	userOptedIn: boolean
	/** Returns true once the run has caused observable side effects. */
	hasSideEffects?: () => boolean
}

/**
 * Shared reliability contract across chat, agent kernel, text transport, and
 * production scheduling. Each layer keeps its own completion semantics (chat
 * freeform + proposal parking vs kernel structured finish) while sharing one
 * deadline, abort, retry budget, attempt attribution, and capability model.
 */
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
	/** Optional turn budget cap. */
	maxTurns?: number
	/** Optional total tool-call cap within a single run. */
	maxToolCalls?: number
	/** Optional output-token ceiling. */
	maxOutputTokens?: number
	/** Capabilities this role/call requires from the model connection. */
	requiredCapabilities?: readonly ModelCapability[]
	/** Known connection capability overrides (e.g. `{ forced_tool: false }` for relays). */
	capabilities?: Partial<Record<ModelCapability, boolean>>
	/** Optional provider fallback guard. */
	fallback?: RunFallbackPolicy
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
	/**
	 * Whether `owner` is permitted to perform another retry under this execution.
	 * Enforces retry ownership, end-to-end retry cap, deadline, and cancellation.
	 */
	canRetry(owner: RetryOwner, retryable?: boolean): boolean
	/**
	 * Consume one retry from the shared end-to-end budget and record attribution.
	 * Returns the 1-based retry number, or `null` if no retry is permitted.
	 */
	consumeRetry(
		owner: RetryOwner,
		info?: { errorCode?: string; reason?: string },
	): number | null
	/**
	 * Record retries already consumed by an inner layer (e.g. transport retries
	 * before surfacing to a scheduler) so outer layers cannot multiply them.
	 */
	absorbRetries(count: number, owner: RetryOwner, reason?: string): void
	canUseFallback(errorCode?: string): boolean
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
			// Avoid keeping Node alive on dangling timers if a caller forgets dispose().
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
		canUseFallback: (errorCode) => canUseProviderFallback(policy, errorCode),
		dispose() {
			if (timer !== undefined) {
				clearTimeout(timer)
				timer = undefined
			}
		},
	}
}

/**
 * Provider fallback is only permitted when:
 * 1. The user explicitly opted into fallback;
 * 2. No side effects have occurred yet;
 * 3. The failure is not a content-moderation / policy block, cancellation, or
 *    authentication error (fallback must never circumvent moderation policy).
 */
export function canUseProviderFallback(
	policy: RunPolicy | undefined,
	errorCode?: string,
): boolean {
	if (!policy?.fallback?.userOptedIn) return false
	if (policy.fallback.hasSideEffects?.()) return false
	if (
		errorCode === 'moderation' ||
		errorCode === 'policy_blocked' ||
		errorCode === 'cancelled' ||
		errorCode === 'auth'
	) {
		return false
	}
	return true
}

function readErrorCode(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined
	if ('code' in error && typeof error.code === 'string') return error.code
	return undefined
}

const knownModelCodes = new Set<string>([
	'network',
	'auth',
	'not_found',
	'moderation',
	'invalid_config',
	'reasoning_limit',
	'context_limit',
	'timed_out',
	'cancelled',
	'internal',
])

export function classifyRunError(
	error: unknown,
	execution?: Pick<RunExecution, 'timedOut' | 'cancelled'>,
): RunErrorClassification {
	const message = error instanceof Error ? error.message : String(error)
	const rawCode = readErrorCode(error)
	const code: TextModelErrorCode | 'unknown' =
		rawCode && knownModelCodes.has(rawCode)
			? (rawCode as TextModelErrorCode)
			: execution?.timedOut()
				? 'timed_out'
				: execution?.cancelled()
					? 'cancelled'
					: 'unknown'
	const timedOut = code === 'timed_out' || Boolean(execution?.timedOut())
	const cancelled =
		!timedOut && (code === 'cancelled' || Boolean(execution?.cancelled()))
	const policyBlocked = code === 'moderation'
	const retryable = !timedOut && !cancelled && code === 'network'
	return {
		code: timedOut ? 'timed_out' : cancelled ? 'cancelled' : code,
		retryable,
		timedOut,
		cancelled,
		policyBlocked,
		message,
	}
}

export type PolicyRole =
	| 'fast'
	| 'main'
	| 'writing'
	| 'visual'
	| 'organizer'
	| 'director'
	| 'writer'
	| 'reviewer-script'
	| 'artist'
	| 'painter-portrait'
	| 'painter-scene'
	| 'painter-variant'
	| 'reviewer-visual'
	| 'illustration-screening'
	| 'chat.main'
	| 'investigator'
	| 'continuity_checker'
	| 'bible_auditor'

const structuredCaps: readonly ModelCapability[] = [
	'forced_tool',
	'strict_schema',
	'cancel',
]
const visualStructuredCaps: readonly ModelCapability[] = [
	'forced_tool',
	'strict_schema',
	'vision',
	'cancel',
]
const chatMainCaps: readonly ModelCapability[] = ['cancel']

/**
 * Explicit policy and capability contract per role preset.
 * Structured production roles and chat sub-agents require forced tool calling
 * and strict schema; visual roles additionally require vision; `chat.main`
 * uses freeform streaming and does not require forced tool choice.
 */
export const rolePolicies: Record<PolicyRole, Omit<RunPolicy, 'signal'>> = {
	fast: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	main: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	writing: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	visual: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: visualStructuredCaps,
	},
	organizer: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	director: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	writer: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	'reviewer-script': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	artist: {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	'painter-portrait': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	'painter-scene': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	'painter-variant': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: structuredCaps,
	},
	'reviewer-visual': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: visualStructuredCaps,
	},
	'illustration-screening': {
		retryOwner: 'transport',
		maxRetries: 2,
		requiredCapabilities: visualStructuredCaps,
	},
	'chat.main': {
		retryOwner: 'transport',
		maxRetries: 2,
		maxTurns: 40,
		requiredCapabilities: chatMainCaps,
	},
	investigator: {
		retryOwner: 'transport',
		maxRetries: 2,
		maxTurns: 15,
		requiredCapabilities: structuredCaps,
	},
	continuity_checker: {
		retryOwner: 'transport',
		maxRetries: 2,
		maxTurns: 15,
		requiredCapabilities: structuredCaps,
	},
	bible_auditor: {
		retryOwner: 'transport',
		maxRetries: 2,
		maxTurns: 15,
		requiredCapabilities: structuredCaps,
	},
}

export function getRolePolicy(
	role: PolicyRole,
	overrides?: RunPolicy,
): RunPolicy {
	const base = rolePolicies[role]
	if (!overrides) return { ...base }
	return {
		...base,
		...overrides,
		requiredCapabilities:
			overrides.requiredCapabilities ?? base.requiredCapabilities,
	}
}

/**
 * Return any capabilities required by `role` that are explicitly reported as
 * unsupported (`false`) in `available`. Unknown (`undefined`) capabilities are
 * not treated as failures so legacy unprobed connections keep working.
 */
export function missingRoleCapabilities(
	role: PolicyRole,
	available: Partial<Record<ModelCapability, boolean | CapabilityCheck>>,
): ModelCapability[] {
	const required = rolePolicies[role].requiredCapabilities ?? []
	return required.filter((cap) => {
		const entry = available[cap]
		return entry === false || (typeof entry === 'object' && !entry.supported)
	})
}
