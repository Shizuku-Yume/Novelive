import type {
	AfterToolCallResult,
	AgentToolCall,
	AgentToolResult,
} from '@earendil-works/pi-agent-core'
import type { CoercingValidator } from '@earendil-works/pi-schema'
import type { AgentSpec, InputLike, Issue, Verdict } from './kernel-types.js'

/**
 * Finish-submission state owned by one run: the kernel main loop reads
 * `values`/`issues`/`finishSucceeded` for its end-of-run accounting and
 * mutates none of it; only the finish verdict handler advances it.
 */
export class FinishState<O> {
	readonly values: O[] = []
	// Rejections of the most recent verify only: a clean later finish clears them.
	issues: Issue[] = []
	finishAttempts = 0
	finishSucceeded = false
}

export type FinishHandlerDeps<I extends InputLike, O> = {
	spec: AgentSpec<I, O>
	input: I
	validator: CoercingValidator<O>
	state: FinishState<O>
	visibleEvidence: ReadonlySet<string>
	emit(kind: 'verify', payload: Record<string, unknown>): void
}

/**
 * The finish tool's `afterToolCall` verdict flow: schema parse feedback,
 * `verify`/`verifyReadEvidence` merging, issue accumulation, and the feedback
 * text returned to the model. Returns `undefined` for calls the flow does
 * not own (non-finish tools, errored executions), exactly as an inline
 * `afterToolCall` hook would.
 */
export async function finishVerdict<I extends InputLike, O>(
	deps: FinishHandlerDeps<I, O>,
	toolCall: AgentToolCall,
	result: AgentToolResult<unknown>,
	isError: boolean,
): Promise<AfterToolCallResult | undefined> {
	const { spec, input, validator, state, visibleEvidence, emit } = deps
	const finishToolName = spec.finishTool.name
	const atomicSubmission = spec.submissionMode === 'atomic'
	if (toolCall.name !== finishToolName || isError) return undefined
	if (atomicSubmission && state.finishSucceeded)
		return {
			content: [
				{
					type: 'text',
					text: `${finishToolName} already accepted an output.`,
				},
			],
			terminate: true,
		}
	const parsed = validator.parse(
		(result.details as { args?: unknown } | undefined)?.args,
	)
	if (!parsed.ok) {
		const feedback = parsed.errors
			.map(({ path, message }) => `- ${path || '(root)'}: ${message}`)
			.join('\n')
		return {
			isError: true,
			content: [
				{
					type: 'text',
					text: `${finishToolName} rejected the submission. Correct the arguments and resubmit:\n${feedback}`,
				},
			],
		}
	}
	state.finishAttempts++
	let verdict: Verdict<O> | { rejected: Issue[] }
	// Product contract (docs/agent-runtime.md §6 step 5): a throwing verify
	// must not crash the run — the whole submission is rejected with the
	// verify error in the reason, which the model sees as an error tool
	// result. This is a kernel-boundary conversion to a visible result, not
	// error swallowing: the failure surfaces to the model and into the
	// 'verify' event payload below.
	try {
		const checked = spec.verify?.(parsed.value, input) ?? {
			accepted: parsed.value,
			rejected: [],
		}
		const evidence = spec.verifyReadEvidence?.(
			checked.accepted,
			visibleEvidence,
		)
		verdict = evidence
			? {
					accepted: evidence.accepted,
					rejected: [...checked.rejected, ...evidence.rejected],
				}
			: checked
	} catch (error) {
		verdict = {
			rejected: [
				{
					pointer: '',
					reason: `verify error: ${error instanceof Error ? error.message : String(error)}`,
				},
			],
		}
	}
	emit('verify', {
		attempt: state.finishAttempts,
		rejected: verdict.rejected.map((item) => ({
			pointer: item.pointer,
			reason: item.reason,
		})),
		...(spec.verifyReadEvidence
			? { visibleEvidenceIds: [...visibleEvidence] }
			: {}),
	})
	if (
		'accepted' in verdict &&
		(!atomicSubmission || verdict.rejected.length === 0)
	)
		state.values.push(verdict.accepted)
	if (verdict.rejected.length === 0) {
		// A fully accepted submission resolves everything: earlier rejected
		// items either were fixed in it or deliberately dropped by the model.
		state.issues = []
	} else {
		for (const item of verdict.rejected) {
			const key = `${item.pointer} ${item.reason}`
			if (
				!state.issues.some(
					(issue) => `${issue.pointer} ${issue.reason}` === key,
				)
			)
				state.issues.push({ pointer: item.pointer, reason: item.reason })
		}
	}
	if (verdict.rejected.length === 0) {
		state.finishSucceeded = true
		return {
			content: [
				{
					type: 'text',
					text: `${finishToolName} accepted; output complete.`,
				},
			],
			terminate: true,
		}
	}
	const feedback = verdict.rejected
		.map((item) => `- ${item.pointer || '(root)'}: ${item.reason}`)
		.join('\n')
	return {
		isError: true,
		content: [
			{
				type: 'text',
				text:
					(atomicSubmission || !('accepted' in verdict)
						? `${finishToolName} rejected the entire submission. Resubmit the complete corrected output, including unchanged items:\n`
						: `${finishToolName} accepted the passing items only; these items were rejected. Resubmit corrected versions of the rejected items:\n`) +
					feedback,
			},
		],
	}
}
