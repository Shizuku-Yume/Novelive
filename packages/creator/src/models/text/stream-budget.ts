import type { RetryOwner } from './errors.js'
import { isDeadlineAbortReason, type RunExecution } from './policy.js'

/**
 * Deadline and transport-retry budget of one stream call, shared by the
 * attempt loop: the end-to-end deadline combines the policy's local cap
 * with the execution controller's remaining time, and transport retries
 * debit the execution's retry budget when one is attached (falling back to
 * the standalone whole-turn resend count when it is not).
 */
export function createStreamBudget({
	policy,
	execution,
	effectiveSignal,
	retryOwner,
	streamStarted,
}: {
	policy: { deadlineMs?: number }
	execution: RunExecution | undefined
	effectiveSignal: AbortSignal | undefined
	retryOwner: RetryOwner
	streamStarted: number
}) {
	const remainingDeadlineMs = (): number | undefined => {
		const execRemaining = execution?.remainingMs()
		const localRemaining =
			policy.deadlineMs !== undefined
				? Math.max(0, policy.deadlineMs - (Date.now() - streamStarted))
				: undefined
		if (execRemaining !== undefined && localRemaining !== undefined)
			return Math.min(execRemaining, localRemaining)
		return execRemaining ?? localRemaining
	}
	const isDeadlineExceeded = () => {
		if (execution?.timedOut()) return true
		if (isDeadlineAbortReason(effectiveSignal?.reason)) return true
		const rem = remainingDeadlineMs()
		return rem !== undefined && rem <= 0
	}
	const canDebitTransportRetry = () =>
		execution
			? execution.canRetry('transport', true) ||
				(execution.retryOwner === 'scheduler' &&
					execution.remainingRetries() > 0 &&
					!execution.timedOut() &&
					!execution.cancelled())
			: true
	const debitTransportRetry = (reason: string, errorCode?: string) => {
		if (!execution) return true
		if (execution.retryOwner === 'transport') {
			return (
				execution.consumeRetry('transport', {
					...(errorCode ? { errorCode } : {}),
					reason,
				}) !== null
			)
		}
		if (
			execution.retryOwner === 'scheduler' &&
			execution.remainingRetries() > 0 &&
			!execution.timedOut() &&
			!execution.cancelled()
		) {
			execution.absorbRetries(1, 'transport', reason)
			return true
		}
		return false
	}
	const headerRetryAllowance = () => {
		if (retryOwner !== 'transport') return 0
		if (!execution) return 2
		if (
			execution.retryOwner !== 'transport' &&
			execution.retryOwner !== 'scheduler'
		) {
			return 0
		}
		return Math.min(2, execution.remainingRetries())
	}
	const isCallerCancelled = () =>
		Boolean(effectiveSignal?.aborted && !isDeadlineExceeded())
	return {
		remainingDeadlineMs,
		isDeadlineExceeded,
		isCallerCancelled,
		canDebitTransportRetry,
		debitTransportRetry,
		headerRetryAllowance,
	}
}
