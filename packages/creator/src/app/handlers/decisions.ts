import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CommandOutput, DraftContent } from '../../contract'
import type { DecisionReceipt, ResolutionInput } from '../../contract/decisions'
import type { CrewQueueSnapshotDto } from '../../contract/queue'
import type { DecisionRef } from '../../contract/refs'
import { gateMatches } from '../../crew'
import {
	answeredDecision,
	assetClaimReceipt,
	type CardAnswer,
	claimDecision,
	conflict,
	type Decision,
	decisionReceipt,
	lateAssetApproval,
	oralDecision,
	previousDecision,
	proposalFor,
	proposalReceipts,
	readDecision,
	saveReceipt,
	scheduleDecision,
	validateDecision,
	visualSelection,
	writeDecision,
} from '../../domain/decisions'
import { retireStartedProposals } from '../../domain/gates'
import { decisionRefFor } from '../../domain/items'
import { prepareOutline, saveOutlineDraft } from '../../domain/outline'
import type { DomainProject, SessionEntryRecord } from '../../domain/project'
import { toCrewQueueSnapshotDto, toProposalDto, toSessionEntryDto } from './dto'
import {
	applySessionEffects,
	publishProposal,
	recordProposal,
} from './proposals'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

function refresh(
	ctx: CrewHandlerContext,
	project: DomainProject,
	row: Decision,
	queue: CrewQueueSnapshotDto,
): DecisionReceipt {
	const receipt = decisionReceipt(project, row, queue)
	if (saveReceipt(project, row, receipt)) {
		const { workId, decisionId, status, resultRoute } = receipt
		ctx.publishWorkEvent(workId, {
			type: 'crew.decisionChanged',
			payload: { workId, decisionId, status, resultRoute },
		})
	}
	return receipt
}
export function refreshQueueReceipts(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	queue: CrewQueueSnapshotDto,
) {
	const rows = project.database
		.prepare(`SELECT decision_id FROM decision WHERE work_id=? AND state='complete'
 AND json_extract(receipt,'$.status') IN ('held','waiting','queued','running','unknown')`)
		.all(workId)
	for (const r of rows)
		refresh(
			ctx,
			project,
			readDecision(project, workId, String(r.decision_id)),
			queue,
		)
}
function verifySource(project: DomainProject, input: ResolutionInput) {
	if (!input.sourceEntryId) return
	const { sessionId } = proposalFor(project, input.workId, input.proposalId)
	const entry = project.store
		.listSessionEntries(sessionId)
		.find((e) => e.entryId === input.sourceEntryId)
	if (
		!entry?.decisionRef ||
		entry.actor !== 'user' ||
		entry.kind !== 'message' ||
		entry.origin !== 'user'
	)
		conflict('请选择本人发出的本次决定。')
	const message = entry.content.message as
		| { content?: { type: string; text?: string }[] }
		| undefined
	const parts = message?.content
	if (parts?.length !== 1 || parts[0].type !== 'text') conflict()
	const oral = oralDecision(
		project,
		input.workId,
		sessionId,
		entry.decisionRef,
		parts[0].text,
	)
	if (
		!oral ||
		oral.proposalId !== input.proposalId ||
		oral.decision !== input.decision ||
		oral.reason !== input.reason ||
		!isDeepStrictEqual(oral.selection, input.selection)
	)
		conflict()
}
export async function resolve(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: ResolutionInput,
	options?: { recordSource?: () => void; recover?: boolean },
) {
	const { workId, proposalId, selection } = input
	return project.locks.withLock(`decision:${workId}`, async () => {
		const scheduler = ctx.ensureScheduler(workId, project)
		const validate = (claimed = false) =>
			validateDecision(
				project,
				input,
				(gate) => gateMatches(project, gate),
				claimed,
			)
		let prepared: Awaited<ReturnType<typeof prepareOutline>> | undefined
		let row = previousDecision(project, input)
		if (!row) {
			if (!options?.recordSource) verifySource(project, input)
			if (selection && 'failedAttemptId' in selection) {
				const receipt = lateAssetApproval(
					project,
					input,
					toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
				)
				if (receipt)
					return {
						proposal: toProposalDto(
							project,
							proposalFor(project, workId, proposalId),
						),
						receipt,
					}
			}
			if (
				selection &&
				'baseRevisions' in selection &&
				input.decision === 'approve'
			) {
				const ref = decisionRefFor(project, workId, proposalId)
				if (
					ref?.decisionKind === 'outline' &&
					ref.itemId === input.itemId &&
					ref.partId === input.partId &&
					input.gateId === ref.gateId &&
					input.expectedRevision === ref.resultRevision &&
					isDeepStrictEqual(ref.target, input.target)
				) {
					saveOutlineDraft(project, workId, input.itemId, selection)
					prepared = await prepareOutline(project, workId, selection)
				}
			}
			row = claimDecision(project, input, validate, options?.recordSource)
		}
		const first = row.state !== 'complete'
		if (row.state === 'claimed') {
			await writeDecision(project, row, {
				validate: () => validate(true),
				prepared,
				record: (p, effect) => recordProposal(project, p, input, effect),
			})
			row = readDecision(project, workId, row.input.decisionId)
		}
		if (row.state === 'written') {
			applySessionEffects(ctx, project, workId, row.effect)
			row = scheduleDecision(project, row, (demand, front) =>
				scheduler.queue.enqueue(workId, {
					demand,
					front,
					autoStart: false,
					silent: true,
				}),
			)
		}
		if (
			!options?.recover &&
			first &&
			row.effect.demand &&
			ctx.deps.resolveModel
		)
			scheduler.queue.advance()
		const receipt = refresh(
			ctx,
			project,
			row,
			toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
		)
		const p = proposalFor(project, workId, proposalId)
		if (first) {
			publishProposal(ctx, project, p)
			if (!options?.recover) scheduler.queue.publish()
		}
		return { proposal: toProposalDto(project, p), receipt }
	})
}

export async function recoverDecisions(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	retireStartedProposals(project, workId)
	const rows = project.database
		.prepare(
			"SELECT decision_id FROM decision WHERE work_id=? AND state!='complete' ORDER BY rowid",
		)
		.all(workId)
	for (const r of rows)
		await resolve(
			ctx,
			project,
			readDecision(project, workId, String(r.decision_id)).input,
			{ recover: true },
		)
}
export async function tryOralDecision(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	sessionId: string,
	content: DraftContent,
	ref: DecisionRef,
	prepare: () => Record<string, unknown>,
): Promise<CommandOutput<'session.send'> | undefined> {
	if (
		content.citations?.length ||
		content.attachmentPaths?.length ||
		(content.focus?.decisionRef &&
			!isDeepStrictEqual(content.focus.decisionRef, ref))
	)
		return
	const command = oralDecision(project, workId, sessionId, ref, content.text)
	if (!command) return
	const sourceEntryId = randomUUID()
	const record = (): SessionEntryRecord =>
		project.store.appendSessionEntry({
			entryId: sourceEntryId,
			sessionId,
			kind: 'message',
			actor: 'user',
			origin: 'user',
			decisionRef: ref,
			focus: content.focus,
			replyToEntryId: content.replyToEntryId,
			effectiveAt: 'now',
			content: prepare(),
		})
	await resolve(
		ctx,
		project,
		{ ...command, sourceEntryId },
		{ recordSource: record },
	)
	const saved = previousDecision(project, command)?.input.sourceEntryId
	const entry =
		project.store
			.listSessionEntries(sessionId)
			.find((e) => e.entryId === saved) ??
		project.store.runInTransaction(record)
	return {
		sessionId,
		mode: 'started',
		effectiveAt: 'now',
		entry: toSessionEntryDto(project, workId, entry),
	}
}

/** 制片照创作者刚说的话点卡；这句话之后才发出的卡，对方还没看过。 */
export async function answerCard(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	sessionId: string,
	answer: CardAnswer,
) {
	const said = project.store
		.listSessionEntries(sessionId)
		.findLast(
			(e) => e.kind === 'message' && e.actor === 'user' && e.origin === 'user',
		)
	const card = project.store.getProposal(answer.proposalId)
	if (!said || !card || (!answer.asked && card.createdAt > said.createdAt))
		conflict('这张卡创作者还没看过，等对方表态后再点。')
	const command = answeredDecision(project, workId, answer)
	if (!command)
		conflict(
			'没能替创作者点这张卡：可能已经处理过，或者选图没说第几张、退回没写意见。',
		)
	const { receipt } = await resolve(
		ctx,
		project,
		{ ...command, sourceEntryId: said.entryId },
		{ recordSource: () => {} },
	)
	return receipt
}

export const decisionsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'decisions',
		register(registry, ctx) {
			registry.register('session.proposal.resolve', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const proposal = project.store.getProposal(input.proposalId)
					return resolve(
						ctx,
						project,
						input.decision === 'approve' &&
							!input.selection &&
							proposal?.workId === input.workId &&
							proposal.actionKind === 'art.desensitize'
							? { ...input, selection: visualSelection(proposal) }
							: input,
					)
				}),
			)
			registry.register('crew.decisions', async ({ workId, proposalIds }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					const queue = ctx.ensureScheduler(workId, project).getQueueSnapshot()
					return proposalReceipts(
						project,
						workId,
						proposalIds,
						toCrewQueueSnapshotDto(queue),
					)
				}),
			)
			registry.register('crew.decision', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const scheduler = ctx.ensureScheduler(input.workId, project)
					const queue = toCrewQueueSnapshotDto(scheduler.getQueueSnapshot())
					return (
						assetClaimReceipt(project, input.workId, input.decisionId, queue) ??
						refresh(
							ctx,
							project,
							readDecision(project, input.workId, input.decisionId),
							queue,
						)
					)
				}),
			)
		},
	}
