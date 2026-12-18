import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ChapterRef } from '@novelive/format/model'
import {
	continuationEntries,
	loadSessionMessages,
	looksLikeScriptText,
} from '../../../agent-runtime'
import {
	type WriterComparison,
	type WriterPreset,
	writerPreparationTools,
} from '../../../contract/writer'
import {
	anchorDisplayLabel,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import { executionReturn } from '../../../domain/decisions'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
	type SessionRecord,
} from '../../../domain/project'
import {
	readChapterScripts,
	withChapterWriteLock,
} from '../../../domain/script'
import { defaultSessionTitle } from '../../../domain/session-title'
import { preferences } from '../../../domain/settings'
import type { WriterDraftSaveResult } from '../../roles'
import {
	buildWriterDraftContext,
	createWriterChapterDraftHook,
} from '../../roles'
import { composeWriting, selectedPreset } from '../../writer'
import { evaluateChapterPlan, isStepEnabled } from '../plan'
import { canReusePipelineStep } from '../recovery'
import { completedReview, requireReviewVersion } from '../review-recovery'
import {
	checkStepGate,
	computeStepInputHash,
	computeWorkflowStepHash,
	emitStepResult,
	extractTextFromAssistantMessage,
	findOrCreateAnchoredSession,
	isPlainRecord,
} from './helpers'
import type {
	StepExecutionContext,
	StepExecutionInput,
	StepExecutionResult,
	StepExecutor,
} from './types'

export interface WriterRequest {
	preset?: WriterPreset
	sceneId?: string
	sourceIds?: readonly string[]
	sampleText?: string
	instruction?: string
	reviewDraft?: string
	preview?: boolean
	inputHash?: string
	gateReturn?: { decisionId: string; reason?: string }
	inputRef?: import('../../../contract/refs').InputRef
	signal?: AbortSignal
	onUsage?: (turn: number, input: number, output: number) => void
}
export type PreparedWriterExecution = Awaited<
	ReturnType<typeof prepareWriterExecution>
>

// 每次角色运行只定位一次初始请求。校正和备料工具结果不改变现稿的位置。
function anchorReviewDraft(reviewDraft: string, instruction: string) {
	const base: AgentMessage = {
		role: 'user',
		content: reviewDraft,
		timestamp: Date.now(),
	}
	let task: AgentMessage | undefined
	return (messages: AgentMessage[]) => {
		task ??=
			messages.find((message) => {
				if (message.role !== 'user') return false
				return (
					(typeof message.content === 'string'
						? message.content
						: message.content
								.filter((part) => part.type === 'text')
								.map((part) => part.text)
								.join('')) === instruction
				)
			}) ?? messages.findLast((m) => m.role === 'user')
		const index = messages.findIndex((m) => m === task)
		return index < 0
			? messages
			: [...messages.slice(0, index), base, ...messages.slice(index)]
	}
}

// 备料和落笔共用任务；以笔记断点所在的备料执行及其前序为准。
async function writerInput(
	project: DomainProject,
	sessionId: string,
	taskId: string,
	ref?: string,
) {
	const entries = project.store.sessions.listTaskMessages(sessionId, taskId)
	const executions = new Map(
		project.database
			.prepare(`SELECT execution_id,resumes_execution_id FROM task_execution
			WHERE session_id=? AND task_id=?`)
			.all(sessionId, taskId)
			.map((row) => [String(row.execution_id), row.resumes_execution_id]),
	)
	const noteEntry =
		ref === undefined ? undefined : entries.find((e) => e.entryId === ref)
	const preparation = new Set<string>()
	let prep =
		ref === undefined ? entries.at(-1)?.executionId : noteEntry?.executionId
	while (prep && executions.has(prep) && !preparation.has(prep)) {
		preparation.add(prep)
		const previous = executions.get(prep)
		prep = typeof previous === 'string' ? previous : undefined
	}
	const replies = entries.filter(
		(e) =>
			e.executionId &&
			preparation.has(e.executionId) &&
			e.actor === 'assistant',
	)
	// 附加答复不是新的备料。选本次备料中第一份已完整写入的笔记。
	for (const entry of replies) {
		if (noteEntry && entry.seq > noteEntry.seq) break
		const [message] = await loadSessionMessages(project, [entry])
		if (message?.role !== 'assistant' || message.stopReason !== 'stop') continue
		const notes = extractTextFromAssistantMessage(message)
		if (!notes || looksLikeScriptText(notes)) continue
		const dispatched = new Set<string>()
		const { ordered } = continuationEntries(entries)
		const steers = ordered.filter((e) => {
			if (e.actor !== 'user' || !e.executionId) return false
			if (
				e.content.queuedForModel === true ||
				executions.get(e.executionId) ||
				dispatched.has(e.executionId)
			)
				return true
			dispatched.add(e.executionId)
			return false
		})
		return {
			notes,
			notesRef: entry.entryId,
			steers: await loadSessionMessages(project, steers),
		}
	}
}

export async function prepareWriterExecution(
	ctx: StepExecutionContext,
	workId: string,
	chapter: ChapterRecord,
	writerSession: SessionRecord,
	request: WriterRequest = {},
) {
	const { project, runtime, options } = ctx
	const ref: ChapterRef = {
		workId,
		volumeId: chapter.volumeId,
		chapterId: chapter.chapterId,
	}

	const baseCtx = options.toolContextFactory
		? await options.toolContextFactory({
				project,
				workId,
				volumeId: chapter.volumeId,
				role: 'writer',
				sessionId: writerSession.sessionId,
			})
		: { project, workId, volumeId: chapter.volumeId }

	const { signal, sceneId } = request
	const prefs = preferences(project, workId)
	const preset =
		request.preset ??
		selectedPreset(
			await options.readWriterCatalog?.(),
			prefs.writerPresetId,
			prefs.writerOverride,
			await baseCtx.writerConfigStore?.read(),
		)
	const { style, constraints, replacements } = preset.writerSettings
	// 现稿只进入模型本轮上下文，不在会话历史重复落盘。
	const { reviewDraft } = request
	const revise = reviewDraft !== undefined
	const draft = await buildWriterDraftContext(project, {
		reviewRevision: revise,
		...ref,
		creationDefaults: baseCtx.creationDefaults,
		customMarks: baseCtx.customMarks
			? Array.from(baseCtx.customMarks)
			: undefined,
		writerStyle: style,
		writerConstraints: constraints,
		sampleText: request.sampleText,
		sceneId,
		blocks: preset.blocks,
		sourceIds: request.sourceIds,
	})
	const knownCharacterIds = new Set(draft.revealedCharacterIds)
	const userPrompt = [draft.userPrompt, request.instruction]
		.filter(Boolean)
		.join('\n\n')
	const resolvedRegistry = await resolveInheritedAssetRegistry(project, {
		level: 'work',
		volumeId: chapter.volumeId,
		workId,
	})
	const registryEntries = resolvedRegistry.registry.entries
	const storeAssets = project.store.listAssets(workId)
	const knownAssetIds =
		storeAssets.length > 0 || registryEntries.length > 0
			? new Set([
					...storeAssets.map((a) => a.assetId),
					...registryEntries.map((e) => e.id),
				])
			: undefined

	let saved: WriterDraftSaveResult | undefined
	let comparison: WriterComparison | undefined
	let issues: string[] = []
	const finishTurn = createWriterChapterDraftHook({
		project,
		ref,
		customMarks: baseCtx.customMarks,
		knownCharacterIds,
		knownAssetIds,
		replacements,
		sceneId,
		paragraphIds: draft.chapterParagraphIds ?? draft.paragraphIds,
		trial: request.preview && !request.instruction,
		reviewInstruction: revise ? request.instruction : undefined,
		onInvalid: (errors) => {
			issues = errors
		},
		onPreview: request.preview
			? (value) => {
					comparison = value
				}
			: undefined,
		onSteerFix: async (fixPrompt, signal) => {
			// 内部修复提示只进入模型上下文（steer），不落会话条目，
			// 会话 DTO 不下发这类面向模型的技术指令。
			signal?.throwIfAborted()
			const msg: AgentMessage = {
				role: 'user',
				content: [{ type: 'text', text: fixPrompt }],
				timestamp: Date.now(),
			}
			runtime.registry.steer(writerSession.sessionId, msg)
		},
		onSaved: (value) => {
			saved = value
		},
	})

	const { sessionId } = writerSession
	const semanticInput = {
		preset,
		systemAddendum: draft.systemAddendum,
		source: draft.source,
		bible: draft.bible,
		context: draft.context,
		userPrompt,
		reviewDraft,
		sceneId,
		preview: request.preview,
	}
	const key = computeStepInputHash({
		inputHash: request.inputHash,
		...semanticInput,
	})
	const semanticKey = computeStepInputHash(semanticInput)
	const point = writerSession.progress
	const matching = point?.inputKey === key || point?.semanticKey === semanticKey
	const knownTask =
		matching && typeof point.taskId === 'string' ? point.taskId : undefined
	const resume =
		point?.phase === 'writing' &&
		knownTask &&
		typeof point.notesRef === 'string'
	let taskId =
		resume || (matching && point?.phase === 'preparing')
			? (knownTask ?? randomUUID())
			: randomUUID()
	let prior = resume ? String(point.notesRef) : undefined
	let prepared: Awaited<ReturnType<typeof writerInput>>
	if (matching && point?.phase === 'preparing' && knownTask) {
		const latest = project.database
			.prepare(`SELECT status FROM task_execution
			WHERE session_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1`)
			.get(sessionId, knownTask)
		if (latest?.status === 'delivered')
			prepared = await writerInput(project, sessionId, knownTask)
	}

	const common = {
		project,
		runtime,
		taskId,
		inputRef: request.inputRef,
		workId,
		volumeId: chapter.volumeId,
		session: writerSession,
		chapterId: chapter.chapterId,
		signal,
	}
	const progress = {
		taskId,
		inputKey: key,
		semanticKey,
		...(request.gateReturn
			? { gateReturnDecisionId: request.gateReturn.decisionId }
			: {}),
	}
	if (!prior && !prepared) {
		signal?.throwIfAborted()
		project.store.runInTransaction(() => {
			project.store.setSessionInputHash(sessionId, null)
			project.store.updateSessionStatus(sessionId, 'idle', {
				progress: { ...progress, phase: 'preparing' },
			})
		})
		const preparationPrompt = [
			`请为「${chapter.title}」备料，输出带出处的笔记。`,
			draft.source,
			draft.bible,
			draft.context,
			request.instruction,
		]
			.filter(Boolean)
			.join('\n\n')
		const prep = await ctx.runRoleTurn({
			...common,
			preparation: true,
			initialMessages: [],
			writing: revise
				? {
						prefix: '',
						inject: anchorReviewDraft(reviewDraft, preparationPrompt),
					}
				: undefined,
			allowedTools: preset.preparationTools ?? writerPreparationTools,
			prompt: {
				text: preparationPrompt,
				displaySummary: request.gateReturn?.reason
					? `创作者退回意见：${request.gateReturn.reason}`
					: `为第 ${chapter.seq} 章「${chapter.title}」备料`,
			},
			checkpoint: async () => {
				const last = project.store.sessions.getEntry(sessionId)
				if (!last?.taskId) throw new Error('编剧未交付完整备料笔记。')
				// 续答成功时，备料笔记可能已由前一次执行交付。
				taskId = common.taskId = progress.taskId = last.taskId
				prepared = await writerInput(project, sessionId, taskId)
				prior = prepared?.notesRef
				return {
					status: 'idle',
					inputHash: null,
					progress: prior
						? { ...progress, phase: 'writing', notesRef: prior }
						: { ...progress, phase: 'preparing' },
				}
			},
		})
		request.onUsage?.(1, prep.usage.input, prep.usage.output)
		if (!prepared) throw new Error('编剧未交付完整备料笔记。')
	}
	prepared ??= await writerInput(project, sessionId, taskId, prior)
	if (!prepared) throw new Error('备料笔记已失效，请核对章节会话。')
	const { notes, notesRef, steers } = prepared
	if (notesRef !== prior)
		project.store.updateSessionStatus(sessionId, 'idle', {
			progress: { ...progress, phase: 'writing', notesRef },
		})
	signal?.throwIfAborted()
	const writing = composeWriting(preset, draft, notes)
	const injectReviewDraft = revise
		? anchorReviewDraft(reviewDraft, userPrompt)
		: undefined
	// 旧预设默认带一次笔记；显式来源（含关闭）完全交给预设编排。
	const initialMessages = steers
	if (!preset.blocks.some((b) => b.source === 'notes'))
		initialMessages.unshift({
			role: 'user',
			content: `### 本轮备料笔记\n${notes}`,
			timestamp: Date.now(),
		})
	const result = await ctx.runRoleTurn({
		...common,
		initialMessages,
		allowedTools: [],
		writing: {
			...writing,
			inject(messages) {
				return writing.inject(
					injectReviewDraft ? injectReviewDraft(messages) : messages,
				)
			},
		},
		promptVars: revise ? { writerMode: 'revision' } : undefined,
		finishTurn,
		prompt: {
			text: userPrompt,
			displaySummary: request.preview
				? sceneId
					? '改写所选场次'
					: '试写一段剧本'
				: request.instruction
					? '按审校意见返修剧本'
					: `创作第 ${chapter.seq} 章「${chapter.title}」剧本`,
		},
		systemAddendum: draft.systemAddendum,
		checkpoint: () => ({
			status: saved || comparison ? 'done' : 'error',
			progress: {
				...progress,
				notesRef,
				phase: saved ? 'validated' : comparison ? 'preview' : 'writing',
				...(!saved && !comparison && issues.length
					? { validationIssues: issues }
					: {}),
				...(saved
					? {
							...(draft.context && draft.prevChapterId
								? { contextChapterId: draft.prevChapterId }
								: {}),
							validatedOutputRef: {
								chapterId: saved.chapterId,
								sceneIds: saved.sceneIds,
								revision: saved.revision,
							},
						}
					: {}),
			},
			inputHash: saved ? (request.inputHash ?? null) : null,
		}),
	})
	request.onUsage?.(2, result.usage.input, result.usage.output)
	signal?.throwIfAborted()
	return { delivered: Boolean(saved), comparison }
}

export async function runWriterRevision(
	ctx: StepExecutionContext,
	input: {
		workId: string
		chapter: ChapterRecord
		writerSession: SessionRecord
		revisionPrompt: string
		gateReturn?: WriterRequest['gateReturn']
		signal?: AbortSignal
	},
): Promise<void> {
	const { workId, chapter, writerSession, revisionPrompt, gateReturn, signal } =
		input
	const current =
		ctx.project.store.getSession(writerSession.sessionId) ?? writerSession
	const { scenes } = await readChapterScripts(ctx.project, chapter)
	const result = await prepareWriterExecution(ctx, workId, chapter, current, {
		instruction: revisionPrompt,
		gateReturn,
		reviewDraft: [
			'### 本轮返修的完整现稿（返修前基准；场景与行号仅供定位）',
			...scenes.map(
				({ sceneId, parsed, source }) =>
					`--- 场景 ${sceneId}：${parsed[0].title} ---\n${source.trimEnd()}`,
			),
		].join('\n\n'),
		inputHash: await computeWorkflowStepHash(ctx, {
			workId,
			stepId: 'chapter_write',
			chapterId: chapter.chapterId,
			volumeId: chapter.volumeId,
			role: 'writer',
			plan: evaluateChapterPlan(ctx.project, workId, chapter),
			...(gateReturn ? {} : { extra: { revisionPrompt } }),
		}),
		signal,
	})
	if (!result.delivered) throw new Error('编剧未交付有效的返修剧本。')
}

export async function previewWriting(
	ctx: StepExecutionContext,
	chapter: ChapterRecord,
	request: WriterRequest,
): Promise<WriterComparison> {
	const session = ctx.project.store.createSession({
		workId: chapter.workId,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: `preview:${chapter.chapterId}:${randomUUID()}`,
		origin: 'user',
		title: request.sceneId ? '选场改写' : '编剧试写',
	})
	const result = await prepareWriterExecution(
		ctx,
		chapter.workId,
		chapter,
		session,
		{ ...request, preview: true },
	)
	if (!result.comparison) throw new Error('编剧没有返回可校验的文本。')
	return result.comparison
}

// 步骤版本是审校循环的起点。以同一制作任务最后实际审过的稿件为准，
// 即使返修备料已覆盖编剧检查点，也不能把现稿当作未写的初稿。
function hasInterruptedReview(
	ctx: StepExecutionContext,
	chapter: ChapterRecord,
	planRevision: string,
) {
	if (!ctx.reuseReviewedWrite || !ctx.productionTaskId) return false
	return ctx.project.database
		.prepare(`SELECT 1 FROM workflow_step_state w JOIN work USING(work_id)
			JOIN task_execution p ON p.execution_id=w.execution_id
			JOIN task_execution e ON e.session_id=w.session_id
			AND json_extract(e.input_ref,'$.productionExecutionId')=p.execution_id
			WHERE w.work_id=? AND w.scope_id=? AND w.step_id='chapter_review'
			AND w.status IN ('failed','interrupted','running')
			AND w.plan_revision=? AND w.settings_revision=work.revision
			AND p.task_kind='production' AND p.task_id=? AND p.status='resumed'
			AND e.work_id=w.work_id AND e.status IN ('delivered','interrupted')
			AND json_extract(e.input_ref,'$.chapterId')=w.scope_id
			AND json_extract(e.input_ref,'$.inputChapterRevision')=?`)
		.get(
			chapter.workId,
			chapter.chapterId,
			planRevision,
			ctx.productionTaskId,
			chapter.revision,
		)
}

export const writeStepExecutor: StepExecutor = {
	id: 'chapter_write',

	matches(stepId: string): boolean {
		return stepId === 'chapter_write'
	},

	async execute(
		ctx: StepExecutionContext,
		input: StepExecutionInput,
	): Promise<StepExecutionResult> {
		const { chapter, workId, signal } = input
		if (!chapter) {
			return { ran: false }
		}

		signal?.throwIfAborted()
		const chapterPlan = evaluateChapterPlan(ctx.project, workId, chapter)

		const writerAnchorLabel = await anchorDisplayLabel(
			ctx.project,
			workId,
			'chapter',
			chapter.chapterId,
		)
		signal?.throwIfAborted()
		const writerSession = findOrCreateAnchoredSession(ctx.project, {
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapter.chapterId,
			origin: 'pipeline',
			title: defaultSessionTitle('writer', 'chapter', writerAnchorLabel),
		})

		if (!isStepEnabled(chapterPlan, 'chapter_write')) {
			return { ran: false, session: writerSession }
		}

		const finishWrite = (ran: boolean, draft = chapter) => {
			const haltOutcome = checkStepGate(
				ctx,
				workId,
				evaluateChapterPlan(ctx.project, workId, draft),
				'chapter_write',
				`chapter_write:${chapter.chapterId}`,
				draft,
			)
			return { haltOutcome, ran, session: writerSession }
		}

		const hasScript = async () => {
			const { scenes } = await readChapterScripts(ctx.project, chapter)
			return (
				scenes.length > 0 && scenes.every((scene) => scene.parsed.length > 0)
			)
		}
		if (
			input.appliedReview ||
			(isStepEnabled(chapterPlan, 'chapter_review') &&
				hasInterruptedReview(ctx, chapter, chapterPlan.planRevision) &&
				(await hasScript()))
		) {
			signal?.throwIfAborted()
			requireReviewVersion(
				ctx.project.store.getChapter(workId, chapter.chapterId),
				input.appliedReview?.inputRevision ?? chapter.revision,
			)
			emitStepResult(
				ctx,
				workId,
				'chapter_write',
				'writer',
				writerSession.sessionId,
				chapter.chapterId,
				true,
			)
			return finishWrite(false)
		}

		const returned = executionReturn(ctx.project, workId, ctx.executionId)
		if (
			returned?.effect.demand?.kind === 'repair' &&
			returned.ref.target.id === chapter.chapterId
		) {
			const { decisionId, reason, proposalId } = returned.input
			const status = writerSession.progress
			const output = status?.validatedOutputRef
			const reused =
				status?.gateReturnDecisionId === decisionId &&
				isPlainRecord(output) &&
				output.revision === chapter.revision
			if (!reused) {
				if (
					chapter.revision !==
					returned.effect.demand.inputRef.inputChapterRevision
				)
					throw new DomainProjectError(
						'conflict',
						'本章剧本已变化，请核对现稿后再继续返修。',
					)
				requireReviewVersion(
					ctx.project.store.getChapter(workId, chapter.chapterId),
					chapter.revision,
				)
				const verdict =
					ctx.project.store.getProposal(proposalId)?.summary.verdict
				const instructions = [
					isPlainRecord(verdict) ? verdict.instruction : undefined,
					reason ? `创作者退回意见：${reason}` : undefined,
				].filter((value): value is string => typeof value === 'string')
				ctx.emit({
					type: 'step_started',
					workId,
					stepId: 'chapter_write',
					role: 'writer',
					sessionId: writerSession.sessionId,
					chapterId: chapter.chapterId,
					origin: writerSession.origin,
				})
				await runWriterRevision(ctx, {
					workId,
					chapter,
					writerSession,
					revisionPrompt: instructions.join('\n\n'),
					gateReturn: { decisionId, reason },
					signal,
				})
			}
			emitStepResult(
				ctx,
				workId,
				'chapter_write',
				'writer',
				writerSession.sessionId,
				chapter.chapterId,
				reused,
			)
			return finishWrite(
				!reused,
				ctx.project.store.getChapter(workId, chapter.chapterId),
			)
		}

		const inputHash = await computeWorkflowStepHash(ctx, {
			stepId: 'chapter_write',
			workId,
			volumeId: chapter.volumeId,
			chapterId: chapter.chapterId,
			role: 'writer',
			plan: chapterPlan,
		})
		signal?.throwIfAborted()

		const cachedWrite =
			Boolean(writerSession.progress?.validatedOutputRef) &&
			canReusePipelineStep(ctx.project, writerSession, inputHash)
		const reviewed =
			!cachedWrite && ctx.reuseReviewedWrite
				? completedReview(ctx.project, chapter)
				: undefined
		const { chapterId } = chapter
		const reviewedReuse =
			reviewed?.writerInputHash === inputHash &&
			(await withChapterWriteLock(ctx.project, workId, chapterId, async () => {
				const reviewHash = await computeWorkflowStepHash(ctx, {
					stepId: 'chapter_review',
					workId,
					volumeId: chapter.volumeId,
					chapterId,
					role: 'reviewer',
					plan: chapterPlan,
				})
				signal?.throwIfAborted()
				requireReviewVersion(
					ctx.project.store.getChapter(workId, chapterId),
					chapter.revision,
				)
				return reviewed.reviewInputHash === reviewHash
			}))
		const willReuse = cachedWrite || Boolean(reviewedReuse)
		if (!willReuse && chapter.status !== 'published') {
			ctx.project.store.updateChapterStatus(
				workId,
				chapter.chapterId,
				'writing',
			)
		}

		signal?.throwIfAborted()
		ctx.emit({
			type: 'step_started',
			workId,
			stepId: 'chapter_write',
			role: 'writer',
			sessionId: writerSession.sessionId,
			chapterId: chapter.chapterId,
			origin: writerSession.origin,
		})

		const writeResult = willReuse
			? undefined
			: await prepareWriterExecution(ctx, workId, chapter, writerSession, {
					inputHash,
					signal,
				})
		signal?.throwIfAborted()

		if (!(await hasScript()) || (!willReuse && !writeResult?.delivered)) {
			const detail = '编剧未交付有效的本章剧本，请检查编剧输出后重试。'
			ctx.project.store.updateChapterStatus(
				workId,
				chapter.chapterId,
				'needs_attention',
			)
			ctx.project.store.updateWorkStatus(workId, 'needs_attention')
			ctx.emit({ type: 'work_needs_attention', workId, detail })
			return {
				haltOutcome: { status: 'needs_attention', detail },
				needsAttention: true,
				ran: true,
				session: writerSession,
			}
		}

		emitStepResult(
			ctx,
			workId,
			'chapter_write',
			'writer',
			writerSession.sessionId,
			chapter.chapterId,
			willReuse,
		)

		if (reviewedReuse)
			requireReviewVersion(
				ctx.project.store.getChapter(workId, chapterId),
				chapter.revision,
			)
		return finishWrite(true)
	},
}
