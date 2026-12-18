import {
	continuationExecutionIds,
	persistUiCard,
	sanitizeCardText,
	type UiCard,
} from '../../../agent-runtime'
import { anchorDisplayLabel } from '../../../domain/assets'
import { executionReturn } from '../../../domain/decisions'
import { ensureGate, offerResult, syncGate } from '../../../domain/gates'
import { finishItem } from '../../../domain/items'
import type { ChapterRecord, DomainProject } from '../../../domain/project'
import { withChapterWriteLock } from '../../../domain/script'
import { defaultSessionTitle } from '../../../domain/session-title'
import type {
	ReviewRequiredFix,
	ReviewReturnToWriterDetails,
	ReviewSubmitDetails,
} from '../../tools'
import { evaluateChapterPlan, getStepReviewCap, isStepEnabled } from '../plan'
import { revisionOf } from '../plan/policy'
import { canReusePipelineStep } from '../recovery'
import { pendingReviewBatch, rebaseReviewBatches } from '../review-downstream'
import {
	completeAppliedReview,
	completedReview,
	recordReviewRecovery,
	requireReviewVersion,
	reviewDownstreamWaitReason,
	reviewRecoveryReason,
} from '../review-recovery'
import {
	checkStepGate,
	computeWorkflowStepHash,
	emitStepResult,
	findOrCreateAnchoredSession,
	getLatestEntrySeq,
	isPlainRecord,
} from './helpers'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'
import { runWriterRevision } from './write'

export interface ReviewRoundOutcome {
	verdict: 'pass' | 'revise'
	summary: string
	returnSummary?: string
	requiredFixes: ReviewRequiredFix[]
	downstreamProposalIds: string[]
}

/** A status card or an assistant's “pass” isn't a signed review. Only
 * successful, chapter-bound tool receipts produced in this turn count. */
export function extractLatestReviewVerdict(
	project: DomainProject,
	reviewerSessionId: string,
	chapterId: string,
	sinceSeq: number,
): ReviewRoundOutcome | undefined {
	let submission: ReviewSubmitDetails['record']
	let returned: ReviewReturnToWriterDetails | undefined
	const downstream = new Set<string>()
	const entries = project.store.listSessionEntries(reviewerSessionId)
	// 只认最后一轮及它实际接续的回执，不能借上一轮的退回单。
	const executionId = entries.findLast(
		(entry) =>
			entry.seq > sinceSeq &&
			entry.kind === 'message' &&
			entry.actor === 'assistant',
	)?.executionId
	if (!executionId) return undefined
	const turn = continuationExecutionIds(project, reviewerSessionId, executionId)

	for (const entry of entries) {
		if (
			!entry.executionId ||
			!turn.has(entry.executionId) ||
			entry.kind !== 'tool'
		)
			continue
		const message = entry.content.message
		if (
			!isPlainRecord(message) ||
			message.role !== 'toolResult' ||
			message.isError === true ||
			!isPlainRecord(message.details)
		)
			continue
		if (message.toolName === 'crew_propose_downstream') {
			const proposal = message.details.proposal
			if (
				isPlainRecord(proposal) &&
				typeof proposal.proposalId === 'string' &&
				pendingReviewBatch(
					project,
					reviewerSessionId,
					chapterId,
					proposal.proposalId,
				)
			)
				downstream.add(proposal.proposalId)
			continue
		}
		if (message.details.chapterId !== chapterId || message.details.ok !== true)
			continue
		if (message.toolName === 'review_return_to_writer') {
			returned = message.details as unknown as ReviewReturnToWriterDetails
		} else if (message.toolName === 'review_submit') {
			submission = (message.details as unknown as ReviewSubmitDetails).record
		}
	}
	if (!submission && !returned) return undefined

	// 正式判定来自审稿结论，退回单补充须修改的条目与出处。
	const verdict = submission?.verdict ?? 'revise'
	const requiredFixes = new Map<string, ReviewRequiredFix>()
	if (verdict === 'revise') {
		// 提交了下游确认提案时，审校已经把问题分流：编剧只接收
		// review_return_to_writer 明确退回的修改项（没有退回单就一项也没有）。
		// 没有下游提案时保持原有兜底：review_submit.issues 仍并入编剧返修单。
		const fixes =
			downstream.size > 0
				? (returned?.requiredFixes ?? [])
				: [
						...(returned?.requiredFixes ?? []),
						...(submission?.issues.map((issue) => ({
							sceneId: issue.sceneId,
							lineId: issue.lineId,
							sourceParagraphId: issue.sourceParagraphId,
							issue: issue.description,
							guidance: issue.suggestion,
						})) ?? []),
					]
		for (const fix of fixes) {
			const key = JSON.stringify([
				fix.sceneId,
				fix.lineId,
				fix.sourceParagraphId,
				fix.issue,
				fix.guidance,
			])
			if (!requiredFixes.has(key)) requiredFixes.set(key, fix)
		}
	}
	// 混合分流时，总评可能包含导演和画师的指令，编剧只读退回单。
	const summary =
		downstream.size && returned
			? (returned.summary ?? '')
			: (submission?.summary ?? returned?.summary ?? '')
	return {
		verdict,
		summary,
		...(returned?.summary && returned.summary !== summary
			? { returnSummary: returned.summary }
			: {}),
		requiredFixes: [...requiredFixes.values()],
		downstreamProposalIds: [...downstream],
	}
}

export function formatReviewRevisionPrompt(
	chapter: ChapterRecord,
	outcome: ReviewRoundOutcome,
): string {
	const fixLines = outcome.requiredFixes.map((fix, idx) => {
		const loc = [
			fix.sceneId ? `场景 ${fix.sceneId}` : undefined,
			fix.lineId ? `句 #${fix.lineId}` : undefined,
			fix.sourceParagraphId ? `原文 ${fix.sourceParagraphId}` : undefined,
		]
			.filter(Boolean)
			.join(' / ')
		return `${idx + 1}. ${loc ? `[${loc}] ` : ''}${fix.issue} -> 修改要求：${fix.guidance}`
	})
	return [
		`审校编辑对章节「${chapter.title}」（${chapter.chapterId}）提出了以下返修要求：`,
		outcome.summary ? `总评：${outcome.summary}` : '',
		outcome.returnSummary ? `退回说明：${outcome.returnSummary}` : '',
		...fixLines,
	]
		.filter(Boolean)
		.join('\n')
}

function offerVerdict(
	ctx: StepExecutionContext,
	chapter: ChapterRecord,
	plan: ReturnType<typeof evaluateChapterPlan>,
	sessionId: string,
	instruction: string,
	summary: string,
	writerInputHash: string,
	reviewInputHash: string,
	appliedReviewItemId?: string,
): StepExecutionResult['haltOutcome'] {
	const { project } = ctx
	const { workId, chapterId, revision } = chapter
	const target = { kind: 'chapter', id: chapterId, chapterId, revision }
	const title = '审稿裁决'
	let card: UiCard | undefined
	const part = project.store.runInTransaction(() => {
		const gate = ensureGate(
			project,
			workId,
			'chapter_review',
			revisionOf(plan.stepMap.chapter_review),
			target,
		)
		const part = offerResult(
			project,
			gate,
			{
				kind: 'review_verdict',
				decisionKind: 'checkpoint',
				label: title,
				summary,
				manual: true,
				ready: true,
				inspection: 'skipped',
				target,
			},
			{
				sessionId,
				issue(_part, proposalId) {
					card = {
						kind: 'proposal',
						status: 'pending_confirm',
						cardId: proposalId,
						title,
						summary: sanitizeCardText(summary),
					}
					const entry = persistUiCard(project, sessionId, card, {
						focus: { kind: 'chapter', id: chapterId },
					})
					return {
						entryId: entry.entryId,
						summary: {
							title,
							summary: card.summary,
							stepId: 'chapter_review',
							chapterId,
							verdict: {
								instruction,
								reviewerSessionId: sessionId,
								writerInputHash,
								reviewInputHash,
							},
						},
					}
				},
			},
		)
		syncGate(project, gate)
		// 核对后的复审已经结束，后续选择只从新的裁决卡继续。
		if (appliedReviewItemId)
			finishItem(project, workId, appliedReviewItemId, 'resolved')
		return part
	})
	if (part.status === 'accepted') return
	project.store.updateWorkStatus(workId, 'waiting_confirm')
	if (card)
		ctx.emit({
			type: 'gate_paused',
			workId,
			stepId: 'chapter_review',
			gateKey: `chapter_review:${chapterId}`,
			chapterId,
			card,
		})
	return { status: 'waiting_confirm', detail: '等待你裁决本章的审稿意见。' }
}
export const reviewStepExecutor: StepExecutor = {
	id: 'chapter_review',

	matches(stepId: string): boolean {
		return stepId === 'chapter_review'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { workId, signal } = input
		if (!input.chapter) {
			return { ran: false }
		}
		const returned = executionReturn(ctx.project, workId, ctx.executionId)
		const repair =
			returned?.effect.demand?.kind === 'repair' &&
			returned.ref.target.id === input.chapter.chapterId
		const chapter = repair
			? ctx.project.store.getChapter(workId, input.chapter.chapterId)
			: input.chapter
		if (!chapter) {
			return { ran: false }
		}
		const returnedVerdict =
			repair &&
			returned.ref.decisionKind === 'checkpoint' &&
			ctx.project.store.getProposal(returned.ref.proposalId)?.summary.verdict
		let chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		if (!isStepEnabled(chapterPlan, 'chapter_review')) {
			return { ran: false }
		}

		const { chapterId } = chapter
		let revision = input.appliedReview?.inputRevision ?? chapter.revision
		const currentChapter = () => ctx.project.store.getChapter(workId, chapterId)
		const verifyVersion = () => {
			signal?.throwIfAborted()
			return requireReviewVersion(currentChapter(), revision)
		}
		const rejectedInputs = new Set<string>()
		const pending = new Set<string>()
		const chapterAnchorLabel = await anchorDisplayLabel(
			ctx.project,
			workId,
			'chapter',
			chapter.chapterId,
		)
		signal?.throwIfAborted()

		const writerSession =
			input.writerSession ??
			findOrCreateAnchoredSession(ctx.project, {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chapter.chapterId,
				origin: 'pipeline',
				title: defaultSessionTitle('writer', 'chapter', chapterAnchorLabel),
			})

		const reviewerSession = findOrCreateAnchoredSession(ctx.project, {
			workId,
			role: 'reviewer',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
			origin: 'pipeline',
			title: defaultSessionTitle('reviewer', 'chapter', chapterAnchorLabel),
			linkedSessionId: writerSession.sessionId,
		})

		const receipt =
			!input.appliedReview && ctx.reuseReviewedWrite
				? completedReview(ctx.project, chapter)
				: undefined
		const finishReview = (
			reviewed: ChapterRecord,
			reused: boolean,
		): StepExecutionResult => {
			emitStepResult(
				ctx,
				workId,
				'chapter_review',
				'reviewer',
				reviewerSession.sessionId,
				chapterId,
				reused,
			)
			if (reused && receipt?.adjudicated)
				return { ran: true, session: reviewerSession }
			const haltOutcome = checkStepGate(
				ctx,
				workId,
				evaluateChapterPlan(ctx.project, workId, reviewed),
				'chapter_review',
				`chapter_review:${chapterId}`,
				reviewed,
			)
			return { haltOutcome, ran: true, session: reviewerSession }
		}
		const writerInputHash = () =>
			computeWorkflowStepHash(ctx, {
				stepId: 'chapter_write',
				workId,
				volumeId: chapter.volumeId,
				chapterId,
				role: 'writer',
				plan: chapterPlan,
			})
		for (let round = 1; ; round++) {
			if (signal?.aborted) {
				return {
					haltOutcome: { status: 'paused', detail: '章节审校步骤已中止。' },
					ran: true,
					session: reviewerSession,
				}
			}

			chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
			if (!isStepEnabled(chapterPlan, 'chapter_review')) {
				break
			}

			const limit = returnedVerdict
				? 1
				: getStepReviewCap(chapterPlan, 'chapter_review')
			const reviewHash = await withChapterWriteLock(
				ctx.project,
				workId,
				chapterId,
				async () => {
					verifyVersion()
					return computeWorkflowStepHash(ctx, {
						stepId: 'chapter_review',
						workId,
						volumeId: chapter.volumeId,
						chapterId,
						role: 'reviewer',
						plan: chapterPlan,
					})
				},
			)
			verifyVersion()

			const reuseReceipt =
				round === 1 &&
				receipt?.sessionId === reviewerSession.sessionId &&
				receipt.reviewInputHash === reviewHash
			const willReuse =
				reuseReceipt ||
				canReusePipelineStep(ctx.project, reviewerSession, reviewHash)
			if (!willReuse && chapter.status !== 'published') {
				ctx.project.store.updateChapterStatus(
					workId,
					chapter.chapterId,
					'reviewing',
				)
			}

			const sinceSeq = getLatestEntrySeq(ctx.project, reviewerSession.sessionId)
			ctx.emit({
				type: 'step_started',
				workId,
				stepId: 'chapter_review',
				role: 'reviewer',
				sessionId: reviewerSession.sessionId,
				chapterId: chapter.chapterId,
				origin: reviewerSession.origin,
			})

			if (reuseReceipt)
				return withChapterWriteLock(ctx.project, workId, chapterId, () =>
					finishReview(verifyVersion(), true),
				)

			const reviewResult = await ctx.runRoleTurn({
				project: ctx.project,
				runtime: ctx.runtime,
				workId,
				volumeId: chapter.volumeId,
				session: reviewerSession,
				handoffFrom: writerSession.sessionId,
				// 复审只查当前稿，旧稿和历次结论留在会话时间线。
				initialMessages: [],
				prompt: {
					text: `请审校章节「${chapter.title}」（${chapter.chapterId}，第 ${round} 轮审校，计划共 ${limit} 轮）：先调用 source_read 与 script_read_chapter 对照原文与剧本，核对${chapterPlan.stepMap.chapter_review.options?.fidelityReview === false ? '' : '忠实度、'}${chapterPlan.stepMap.chapter_review.options?.styleReview === true ? '文风、' : ''}连贯性、术语与剧本格式，然后调用 review_submit 提交结论；如需编剧修改，请同时调用 review_return_to_writer 说明具体修改项。达到计划轮数不是通过条件。`,
					displaySummary: `审校第 ${chapter.seq} 章「${chapter.title}」剧本（第 ${round} 轮）`,
				},
				chapterId: chapter.chapterId,
				inputHash: reviewHash,
				inputRef: {
					chapterId,
					inputChapterRevision: revision,
					upstreamResultRefs: [],
				},
				verifyInput: verifyVersion,
				signal,
			})

			// Network turns never hold the chapter lock. Only accept the tool
			// verdict (including a reused one) against the captured revision.
			const consumed = await withChapterWriteLock(
				ctx.project,
				workId,
				chapterId,
				async () => {
					signal?.throwIfAborted()
					const current = currentChapter()
					if (current?.revision !== revision) {
						const latest = ctx.project.store.getSession(
							reviewerSession.sessionId,
						)
						if (
							latest?.lastEntryId === reviewResult.session.lastEntryId &&
							latest?.inputHash === reviewHash
						)
							ctx.project.store.setSessionInputHash(
								reviewerSession.sessionId,
								null,
							)
					}
					const reviewed = requireReviewVersion(current, revision)
					const outcome = extractLatestReviewVerdict(
						ctx.project,
						reviewerSession.sessionId,
						chapterId,
						reviewResult.reused ? 0 : sinceSeq,
					)
					if (!outcome)
						ctx.project.store.setSessionInputHash(
							reviewerSession.sessionId,
							null,
						)
					if (outcome?.verdict !== 'pass') return { outcome }
					const result = finishReview(reviewed, reviewResult.reused)
					if (
						input.appliedReview &&
						(!result.haltOutcome ||
							result.haltOutcome.status === 'waiting_confirm')
					)
						completeAppliedReview(
							ctx.project,
							input.appliedReview,
							reviewed,
							reviewResult.session,
							{
								writerInputHash: await writerInputHash(),
								reviewInputHash: reviewHash,
							},
						)
					return { result }
				},
			)
			if (consumed.result) return consumed.result
			const { outcome } = consumed
			const downstream =
				outcome?.downstreamProposalIds.length && !outcome.requiredFixes.length
					? outcome.downstreamProposalIds
					: undefined
			const writerEnabled = isStepEnabled(chapterPlan, 'chapter_write')
			if (
				outcome &&
				(chapterPlan.stepMap.chapter_review.gate === 'manual' ||
					(!downstream && round >= limit))
			) {
				const inputHash = await writerInputHash()
				const haltOutcome = offerVerdict(
					ctx,
					verifyVersion(),
					chapterPlan,
					reviewerSession.sessionId,
					formatReviewRevisionPrompt(chapter, outcome),
					[outcome.summary, ...outcome.requiredFixes.map((f) => f.guidance)]
						.filter(Boolean)
						.join('\n'),
					inputHash,
					reviewHash,
					input.appliedReview?.itemId,
				)
				return { haltOutcome, ran: true, session: reviewerSession }
			}
			const equivalent =
				outcome && writerEnabled && rejectedInputs.has(reviewHash)
			if (!outcome || downstream || equivalent || !writerEnabled) {
				const detail = !outcome
					? '未收到本轮审稿结论，请核对审稿记录。'
					: downstream
						? reviewDownstreamWaitReason
						: writerEnabled
							? reviewRecoveryReason
							: '审稿要求返修，但本章编剧步骤已关闭。'
				const itemId =
					downstream || equivalent
						? await recordReviewRecovery(
								ctx.project,
								chapter,
								reviewerSession.sessionId,
								revision,
								ctx.productionTaskId,
								signal,
								downstream,
							)
						: undefined
				ctx.project.store.updateChapterStatus(
					workId,
					chapter.chapterId,
					'needs_attention',
				)
				ctx.project.store.updateWorkStatus(workId, 'needs_attention')
				ctx.emit({ type: 'work_needs_attention', workId, detail, itemId })
				return {
					haltOutcome: { status: 'needs_attention', detail },
					needsAttention: true,
					ran: true,
					session: reviewerSession,
				}
			}
			rejectedInputs.add(reviewHash)
			for (const id of outcome.downstreamProposalIds) pending.add(id)
			verifyVersion()
			const revisionPrompt = formatReviewRevisionPrompt(chapter, outcome)
			await runWriterRevision(ctx, {
				workId,
				chapter,
				writerSession,
				revisionPrompt,
				signal,
			})
			const saved = ctx.project.store.getSession(writerSession.sessionId)
				?.progress?.validatedOutputRef
			if (!isPlainRecord(saved) || typeof saved.revision !== 'number')
				throw new Error('未找到本轮编剧返修交付的剧本版本。')
			// 后续纯文本轮也会推进章节版本，只跟随本次任务收过回执的待批卡。
			if (pending.size && saved.revision > revision) {
				requireReviewVersion(currentChapter(), saved.revision)
				rebaseReviewBatches(
					ctx.project,
					pending,
					chapter,
					revision,
					saved.revision,
				)
			}
			revision = saved.revision
		}

		chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)
		const reviewGate = checkStepGate(
			ctx,
			workId,
			chapterPlan,
			'chapter_review',
			`chapter_review:${chapter.chapterId}`,
			chapter,
		)
		return {
			...(reviewGate ? { haltOutcome: reviewGate } : {}),
			ran: true,
			session: reviewerSession,
		}
	},
}
