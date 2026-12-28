import {
	continuationExecutionIds,
	persistUiCard,
	sanitizeCardText,
	type UiCard,
} from '../../../agent-runtime'
import { anchorDisplayLabel, chapterHeading } from '../../../domain/assets'
import { executionReturn } from '../../../domain/decisions'
import { ensureGate, offerResult, syncGate } from '../../../domain/gates'
import { finishItem } from '../../../domain/items'
import type { ChapterRecord, DomainProject } from '../../../domain/project'
import {
	readChapterScripts,
	withChapterWriteLock,
} from '../../../domain/script'
import { defaultSessionTitle } from '../../../domain/session-title'
import {
	type ReviewRequiredFix,
	type ReviewReturnToWriterDetails,
	type ReviewSubmitDetails,
	reviewLineFixes,
	type SceneLineFix,
	saveLineFixes,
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
import { reviewBrief } from './brief'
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
import { presetFor, runWriterRevision, writerToolContext } from './write'

export interface ReviewRoundOutcome {
	verdict: 'pass' | 'revise'
	summary: string
	returnSummary?: string
	requiredFixes: ReviewRequiredFix[]
	/** 审稿已给出改法、由程序直接写入的句子。 */
	lineFixes: SceneLineFix[]
	/** 还有没解决的严重问题，不能带着往下做。 */
	critical: boolean
	downstreamProposalIds: string[]
}

/** A status card or an assistant's “pass” isn't a signed review. Only
 * successful, chapter-bound tool receipts produced in this turn count. */
function extractLatestReviewVerdict(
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
	const lineFixes = reviewLineFixes(submission?.issues ?? [])
	if (verdict === 'revise') {
		// 提交了下游确认提案时，审校已经把问题分流：编剧只接收
		// review_return_to_writer 明确退回的修改项（没有退回单就一项也没有）。
		// 没有下游提案时保持原有兜底：review_submit.issues 仍并入编剧返修单。
		const fixes =
			downstream.size > 0
				? (returned?.requiredFixes ?? [])
				: [
						...(returned?.requiredFixes ?? []),
						...(submission?.issues
							.filter((issue) => !issue.fix)
							.map((issue) => ({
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
		lineFixes,
		critical: submission
			? submission.issues.some((i) => i.severity === 'critical' && !i.fix)
			: true,
		downstreamProposalIds: [...downstream],
	}
}

function formatReviewRevisionPrompt(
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
const reviewTools = [
	'review_submit',
	'review_return_to_writer',
	'crew_propose_downstream',
	'source_read',
	'source_search',
	'bible_read',
	'bible_search',
	'script_read_chapter',
	'script_read_context',
	'script_search',
	'craft_read',
	'rules_list',
] as const

function reviewPrompt(
	chapter: ChapterRecord,
	options: Record<string, unknown> | undefined,
	brief: string,
	staged: boolean,
) {
	const checks = [
		options?.fidelityReview !== false && '忠实度',
		options?.styleReview === true && '文风',
		'连贯性',
		'术语',
		'剧本格式',
	].filter(Boolean)
	return [
		`请审校章节「${chapter.title}」（${chapter.chapterId}）。原文、设定、上一章末尾和现稿都附在下面，不用重读；对照后核对${checks.join('、')}，一次列全问题。`,
		'同次 review_submit 用 visibleChanges 交接原文和现稿明确发生的画面变化（每场通常 0–4 项，可空）。每项填 sceneId、lineId、change；叙述中确实进场的人用 entrants 列全角色 ID，同句同人只填一次。写清画外和暂不揭示身份的语境。这不是问题单，不要为此改稿。',
		'旁白正在介绍或描写谁，用 narration 按 sceneId、lineId 逐句列 subjects 角色编号，代词、改称沿用本人；其中原文要求此刻不能入画者列入 unseen。这不是登场。仅提名、回忆、假设、转述和画外声音不算。没有明确对象就不填。',
		'能改到句子的问题都在 review_submit 的对应条目里附上 fix，程序会直接写入，不再退给编剧；只有要重新编写的问题才不附。' +
			(staged
				? '本章已经排过演出：演出或画面要返工时，先提交下游提案（文字也要编剧改的再加退回单），review_submit 放在最后；提交后本轮结束。'
				: '本章还没排演出、没有画面，不用考虑返工；提交后本轮结束。'),
		brief,
	].join('\n\n')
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
		const reviewHashNow = () =>
			withChapterWriteLock(ctx.project, workId, chapterId, async () => {
				verifyVersion()
				return computeWorkflowStepHash(ctx, {
					stepId: 'chapter_review',
					workId,
					volumeId: chapter.volumeId,
					chapterId,
					role: 'reviewer',
					plan: chapterPlan,
				})
			})
		// 须在章节锁内调用：以核对过的版本结束审稿并放行。
		const pass = async (
			reviewed: ChapterRecord,
			reviewHash: string,
			reused: boolean,
		) => {
			const result = finishReview(reviewed, reused)
			const session = ctx.project.store.getSession(reviewerSession.sessionId)
			if (
				input.appliedReview &&
				session &&
				(!result.haltOutcome || result.haltOutcome.status === 'waiting_confirm')
			)
				completeAppliedReview(
					ctx.project,
					input.appliedReview,
					reviewed,
					session,
					{
						writerInputHash: await writerInputHash(),
						reviewInputHash: reviewHash,
					},
				)
			return result
		}
		const verdictCard = async (
			outcome: ReviewRoundOutcome,
			reviewHash: string,
			note?: string,
		): Promise<StepExecutionResult> => ({
			haltOutcome: offerVerdict(
				ctx,
				verifyVersion(),
				chapterPlan,
				reviewerSession.sessionId,
				formatReviewRevisionPrompt(chapter, outcome),
				[outcome.summary, ...outcome.requiredFixes.map((f) => f.guidance), note]
					.filter(Boolean)
					.join('\n'),
				await writerInputHash(),
				reviewHash,
				input.appliedReview?.itemId,
			),
			ran: true,
			session: reviewerSession,
		})
		// 现稿就此过审；没改的意见留在审稿会话里，重跑时不再审同一份稿。
		const settle = async (reviewHash: string): Promise<StepExecutionResult> => {
			const { store } = ctx.project
			store.updateSessionStatus(reviewerSession.sessionId, 'done', {
				progress: {
					...store.getSession(reviewerSession.sessionId)?.progress,
					fixedReviewHash: reviewHash,
				},
			})
			return {
				...(await withChapterWriteLock(ctx.project, workId, chapterId, () =>
					pass(verifyVersion(), reviewHash, false),
				)),
				ran: true,
			}
		}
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
			let reviewHash = await reviewHashNow()
			verifyVersion()

			const reuseReceipt =
				round === 1 &&
				((receipt?.sessionId === reviewerSession.sessionId &&
					receipt.reviewInputHash === reviewHash) ||
					// 上次的改法已经写入，这份现稿就是审过的稿子。
					ctx.project.store.getSession(reviewerSession.sessionId)?.progress
						?.fixedReviewHash === reviewHash)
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

			const { scenes } = await readChapterScripts(ctx.project, {
				workId,
				volumeId: chapter.volumeId,
				chapterId,
			})
			const reviewResult = await ctx.runRoleTurn({
				project: ctx.project,
				runtime: ctx.runtime,
				workId,
				volumeId: chapter.volumeId,
				session: reviewerSession,
				handoffFrom: writerSession.sessionId,
				// 复审只查当前稿，旧稿和历次结论留在会话时间线。
				initialMessages: [],
				allowedTools: reviewTools,
				deliverWith: ['review_submit'],
				prompt: {
					text: reviewPrompt(
						chapter,
						chapterPlan.stepMap.chapter_review.options,
						await reviewBrief(
							ctx.project,
							{ workId, volumeId: chapter.volumeId, chapterId },
							(
								await presetFor(
									ctx,
									workId,
									await writerToolContext(
										ctx,
										{ workId, volumeId: chapter.volumeId, chapterId },
										reviewerSession.sessionId,
									),
								)
							).writerSettings,
						),
						scenes.some(({ source }) => /^@/m.test(source)),
					),
					displaySummary: `审校${chapterHeading(chapter)}剧本${round > 1 ? `（第 ${round} 轮）` : ''}`,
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
					if (outcome?.verdict !== 'pass' || outcome.lineFixes.length)
						return { outcome }
					return {
						result: await pass(reviewed, reviewHash, reviewResult.reused),
					}
				},
			)
			if (consumed.result) return consumed.result
			const { outcome } = consumed
			const manual = chapterPlan.stepMap.chapter_review.gate === 'manual'
			// 审稿写明改法的句子由程序直接写入；剩下的才需要编剧或创作者处理。
			if (
				outcome?.lineFixes.length &&
				(!manual || outcome.verdict === 'pass')
			) {
				verifyVersion()
				await saveLineFixes(
					ctx.project,
					{ workId, volumeId: chapter.volumeId, chapterId },
					outcome.lineFixes,
					'reviewer',
					signal,
				)
				const before = revision
				revision = currentChapter()?.revision ?? revision
				if (outcome.downstreamProposalIds.length && revision > before)
					rebaseReviewBatches(
						ctx.project,
						new Set(outcome.downstreamProposalIds),
						chapter,
						before,
						revision,
					)
				reviewHash = await reviewHashNow()
				if (
					!outcome.requiredFixes.length &&
					!outcome.downstreamProposalIds.length
				) {
					return settle(reviewHash)
				}
			}
			const downstream =
				outcome?.downstreamProposalIds.length && !outcome.requiredFixes.length
					? outcome.downstreamProposalIds
					: undefined
			const writerEnabled = isStepEnabled(chapterPlan, 'chapter_write')
			if (outcome && (manual || (!downstream && round >= limit)))
				return manual || outcome.critical
					? verdictCard(outcome, reviewHash)
					: settle(reviewHash)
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
			const saved = await runWriterRevision(ctx, {
				workId,
				chapter,
				writerSession,
				revisionPrompt,
				signal,
			})
			// 编剧认为不用改：不再来回送审，只有严重问题才请创作者定。
			if (saved.revision === revision)
				return outcome.critical
					? verdictCard(
							outcome,
							reviewHash,
							saved.reply && `编剧说明：${saved.reply}`,
						)
					: settle(reviewHash)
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
