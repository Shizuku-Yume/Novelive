import type { CommandInput, Proposal } from '../contract'
import { injectJobResult, trackJob } from './background'
import { resumePendingTurn } from './recovery'
import type { Resolution } from './service-deps'
import type { ChatServiceState, LaunchTurn } from './service-state'
import { approvePending, chatError } from './store'

export function getProposal(state: ChatServiceState, proposalId: string) {
	return state.store.proposal(proposalId).proposal
}

export async function resolveProposal(
	state: ChatServiceState,
	launch: LaunchTurn,
	input: CommandInput<'proposal.resolve'>,
	signal: AbortSignal,
): Promise<Resolution> {
	const { proposalId, decision } = input
	const { proposal, rewrite } = state.store.proposal(proposalId)
	if (proposal.status !== 'pending') {
		if (
			proposal.status === 'approved' &&
			proposal.sessionId &&
			!signal.aborted &&
			!state.resolving.has(proposalId)
		)
			resumePendingTurn(state, launch, proposal.sessionId, proposal.id)
		return { status: 'resolved', proposal, ...(rewrite ? { rewrite } : {}) }
	}
	if (state.closing || state.resolving.has(proposalId))
		throw chatError('stale_revision', '提议正在处理')
	signal.throwIfAborted()
	const task = Promise.resolve().then(() =>
		resolvePending(state, launch, proposal, decision, signal),
	)
	state.resolving.set(proposalId, { sessionId: proposal.sessionId, task })
	try {
		return await task
	} finally {
		state.resolving.delete(proposalId)
		if (proposal.sessionId) injectJobResult(state, launch, proposal.sessionId)
	}
}

async function resolvePending(
	state: ChatServiceState,
	launch: LaunchTurn,
	proposal: Proposal,
	decision: CommandInput<'proposal.resolve'>['decision'],
	signal: AbortSignal,
): Promise<Resolution> {
	signal.throwIfAborted()
	let resolved: ReturnType<ChatServiceState['store']['resolve']>
	if (decision.kind === 'approve') {
		if (!state.options.proposals)
			throw chatError('invalid_config', '提议执行器未配置')
		const result = await state.options.proposals.applyIfCurrent(
			proposal,
			signal,
			(db, rewrite) => approvePending(db, proposal, rewrite),
		)
		if (result.status === 'stale') {
			const current = state.store.proposal(proposal.id)
			return current.proposal.status === 'pending'
				? { status: 'stale', proposal }
				: {
						status: 'resolved',
						proposal: current.proposal,
						...(current.rewrite ? { rewrite: current.rewrite } : {}),
					}
		}
		if (result.status === 'restricted') return { ...result, proposal }
		resolved = state.store.resolve(
			proposal,
			'approved',
			undefined,
			result.rewrite,
			proposal.sessionId && result.job
				? { jobId: result.job.jobId }
				: undefined,
		)
		const { sessionId } = resolved.proposal
		const job = result.job
		if (sessionId && job)
			trackJob(state, launch, sessionId, proposal.id, (signal) =>
				job.watch(signal),
			)
	} else {
		resolved = state.store.resolve(proposal, 'rejected', decision.reason)
	}
	if (proposal.sessionId)
		resumePendingTurn(state, launch, proposal.sessionId, proposal.id)
	return {
		status: 'resolved',
		proposal: resolved.proposal,
		...(resolved.rewrite ? { rewrite: resolved.rewrite } : {}),
	}
}
