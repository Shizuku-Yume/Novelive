import { anchorDisplayLabel } from '../../../domain/assets'
import type { ChapterRecord, DomainProject } from '../../../domain/project'
import { withChapterWriteLock } from '../../../domain/script'
import { defaultSessionTitle } from '../../../domain/session-title'
import type {
	ReviewRequiredFix,
	ReviewReturnToWriterDetails,
	ReviewSubmitDetails,
} from '../../tools'
import { evaluateChapterPlan, isStepEnabled } from '../plan'
import { canReusePipelineStep } from '../recovery'
import {
	completeAppliedReview,
	completedReview,
	recordReviewRecovery,
	requireReviewVersion,
	reviewDownstreamWaitImpact,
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
	/** 本轮是否有成功的 review_return_to_writer 回执。 */
	returnedToWriter: boolean
	/** 同一轮执行中成功提交的 crew_propose_downstream 确认提案。 */
	downstreamProposals: ReviewDownstreamProposal[]
}

export interface ReviewDownstreamProposal {
	proposalId: string
	actionKind: string
	targetKind: string
	targetId: string
	targetRevision: number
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
	const downstreamProposals = new Map<string, ReviewDownstreamProposal>()
	const entries = project.store.listSessionEntries(reviewerSessionId)
	// 包括复用在内，只读最后一次实际审稿执行的回执；不能借上一轮的退回单。
	const executionId = entries.findLast(
		(entry) =>
			entry.seq > sinceSeq &&
			entry.kind === 'message' &&
			entry.actor === 'assistant',
	)?.executionId
	if (!executionId) return undefined

	for (const entry of entries) {
		if (
			entry.seq <= sinceSeq ||
			entry.executionId !== executionId ||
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
		// 下游确认提案不是按章节的回执：成功时 details.proposal 是持久化后的
		// ProposalRecord（没有 chapterId/ok 字段）。只认同一轮 execution 的成功回执。
		if (message.toolName === 'crew_propose_downstream') {
			const proposal = message.details.proposal
			if (
				!isPlainRecord(proposal) ||
				typeof proposal.proposalId !== 'string' ||
				!proposal.proposalId ||
				typeof proposal.actionKind !== 'string' ||
				typeof proposal.targetKind !== 'string' ||
				typeof proposal.targetId !== 'string'
			)
				continue
			downstreamProposals.set(proposal.proposalId, {
				proposalId: proposal.proposalId,
				actionKind: proposal.actionKind,
				targetKind: proposal.targetKind,
				targetId: proposal.targetId,
				targetRevision:
					typeof proposal.targetRevision === 'number'
						? proposal.targetRevision
						: 0,
			})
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
			downstreamProposals.size > 0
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
	const summary = submission?.summary ?? returned?.summary ?? ''
	return {
		verdict,
		summary,
		...(returned?.summary && returned.summary !== summary
			? { returnSummary: returned.summary }
			: {}),
		requiredFixes: [...requiredFixes.values()],
		returnedToWriter: Boolean(returned),
		downstreamProposals: [...downstreamProposals.values()],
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

export const reviewStepExecutor: StepExecutor = {
	id: 'chapter_review',

	matches(stepId: string): boolean {
		return stepId === 'chapter_review'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { chapter, workId, signal } = input
		if (!chapter) {
			return { ran: false }
		}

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
		const writerInputHash =
			input.appliedReview &&
			(await computeWorkflowStepHash(ctx, {
				stepId: 'chapter_write',
				workId,
				volumeId: chapter.volumeId,
				chapterId,
				role: 'writer',
				plan: chapterPlan,
			}))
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
				prompt: {
					text: `请审校章节「${chapter.title}」（${chapter.chapterId}，第 ${round} 轮审校，计划共 ${chapterPlan.stepMap.chapter_review.maxReviewRounds} 轮）：先调用 source_read 与 script_read_chapter 对照原文与剧本，核对${chapterPlan.stepMap.chapter_review.options?.fidelityReview === false ? '' : '忠实度、'}${chapterPlan.stepMap.chapter_review.options?.styleReview === true ? '文风、' : ''}连贯性、术语与剧本格式，然后调用 review_submit 提交结论；如需编剧修改，请同时调用 review_return_to_writer 说明具体修改项。达到计划轮数不是通过条件。`,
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
				() => {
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
					if (outcome?.verdict !== 'pass') return { outcome }
					const result = finishReview(reviewed, reviewResult.reused)
					if (
						input.appliedReview &&
						writerInputHash !== undefined &&
						(!result.haltOutcome ||
							result.haltOutcome.status === 'waiting_confirm')
					)
						completeAppliedReview(
							ctx.project,
							input.appliedReview,
							reviewed,
							reviewResult.session,
							{ writerInputHash, reviewInputHash: reviewHash },
						)
					return { result }
				},
			)
			if (consumed.result) return consumed.result
			const { outcome } = consumed
			// 审校把问题交给了下游确认提案，却没有 review_return_to_writer：
			// 本轮没有编剧应改的退回单，不能拿 review_submit.issues 兜底让编剧重写。
			// 登记复审恢复事项并停机等待：下游确认并改完舞台/素材（剧本指纹变化）
			// 后「继续复审」才会重新审校，同一个审校结论不会被反复当文本返修。
			if (
				outcome?.verdict === 'revise' &&
				!outcome.returnedToWriter &&
				outcome.downstreamProposals.length > 0
			) {
				const detail = reviewDownstreamWaitReason
				const itemId = await recordReviewRecovery(
					ctx.project,
					chapter,
					reviewerSession.sessionId,
					revision,
					ctx.productionTaskId,
					signal,
					{ reason: detail, impact: reviewDownstreamWaitImpact },
				)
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
			const writerEnabled = isStepEnabled(chapterPlan, 'chapter_write')
			const equivalent =
				outcome && writerEnabled && rejectedInputs.has(reviewHash)
			if (!outcome || equivalent || !writerEnabled) {
				const detail = !outcome
					? '未收到本轮审稿结论，请核对审稿记录。'
					: !writerEnabled
						? '审稿要求返修，但本章编剧步骤已关闭。'
						: reviewRecoveryReason
				const itemId = equivalent
					? await recordReviewRecovery(
							ctx.project,
							chapter,
							reviewerSession.sessionId,
							revision,
							ctx.productionTaskId,
							signal,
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
			// 本轮同时提交了舞台/素材下游提案时，编剧改稿会推进章节 revision。
			// 把刚提交、仍是本轮审校所看版本的下游提案对齐到新 revision，避免它
			// 刚提交就因目标版本过期而失效；已处理、已过期或目标不是本章的不动。
			const nextRevision = saved.revision
			if (
				nextRevision !== revision &&
				ctx.project.store.getChapter(workId, chapterId)?.revision ===
					nextRevision
			) {
				for (const proposal of outcome.downstreamProposals) {
					if (
						proposal.targetKind !== 'chapter' ||
						proposal.targetId !== chapterId ||
						proposal.targetRevision !== revision
					)
						continue
					ctx.project.store.rebasePendingProposal(
						proposal.proposalId,
						revision,
						nextRevision,
					)
				}
			}
			revision = nextRevision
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
