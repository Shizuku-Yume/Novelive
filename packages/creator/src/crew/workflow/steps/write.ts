import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ChapterRef } from '@novelive/format/model'
import {
	type WriterComparison,
	type WriterPreset,
	writerPreparationTools,
} from '../../../contract/writer'
import {
	anchorDisplayLabel,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import type { ChapterRecord, SessionRecord } from '../../../domain/project'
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
	inputRef?: import('../../../contract/refs').InputRef
	signal?: AbortSignal
	onUsage?: (turn: number, input: number, output: number) => void
}
export type PreparedWriterExecution = Awaited<
	ReturnType<typeof prepareWriterExecution>
>

// 每次角色运行只定位一次初始请求。校正和备料工具结果不改变现稿的位置。
function anchorReviewDraft(reviewDraft: string) {
	const base: AgentMessage = {
		role: 'user',
		content: reviewDraft,
		timestamp: Date.now(),
	}
	let task: AgentMessage | undefined
	return (messages: AgentMessage[]) => {
		task ??= messages.findLast((m) => m.role === 'user')
		const index = messages.findIndex((m) => m === task)
		return index < 0
			? messages
			: [...messages.slice(0, index), base, ...messages.slice(index)]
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
	const key = computeStepInputHash({
		inputHash: request.inputHash,
		preset,
		systemAddendum: draft.systemAddendum,
		source: draft.source,
		bible: draft.bible,
		context: draft.context,
		userPrompt,
		reviewDraft,
		sceneId,
		preview: request.preview,
	})
	const point = writerSession.progress
	const resume =
		point?.phase === 'writing' &&
		point.inputKey === key &&
		typeof point.notesRef === 'string' &&
		typeof point.taskId === 'string'
	const taskId = resume ? String(point.taskId) : randomUUID()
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
	const progress = { taskId, inputKey: key }
	let notesRef = resume ? String(point.notesRef) : undefined
	let notes = ''
	if (notesRef) {
		const entry = project.store
			.listSessionEntries(sessionId)
			.find((e) => e.entryId === notesRef)
		notes = extractTextFromAssistantMessage(
			entry?.content.message as AgentMessage | undefined,
		)
		if (!notes) throw new Error('备料笔记已失效，请核对章节会话。')
	} else {
		signal?.throwIfAborted()
		project.store.runInTransaction(() => {
			project.store.setSessionInputHash(sessionId, null)
			project.store.updateSessionStatus(sessionId, 'idle', {
				progress: { ...progress, phase: 'preparing' },
			})
		})
		const prep = await ctx.runRoleTurn({
			...common,
			preparation: true,
			writing: revise
				? {
						prefix: '',
						inject: anchorReviewDraft(reviewDraft),
					}
				: undefined,
			allowedTools: preset.preparationTools ?? writerPreparationTools,
			prompt: {
				text: [
					`请为「${chapter.title}」备料，输出带出处的笔记。`,
					draft.source,
					draft.bible,
					draft.context,
					request.instruction,
				]
					.filter(Boolean)
					.join('\n\n'),
				displaySummary: `为第 ${chapter.seq} 章「${chapter.title}」备料`,
			},
			checkpoint: (session, message) => {
				notes = extractTextFromAssistantMessage(message)
				notesRef = session.lastEntryId
				if (!notesRef || !notes) throw new Error('编剧未交付备料笔记。')
				return {
					status: 'idle',
					inputHash: null,
					progress: { ...progress, phase: 'writing', notesRef },
				}
			},
		})
		request.onUsage?.(1, prep.usage.input, prep.usage.output)
	}
	signal?.throwIfAborted()
	const writing = composeWriting(preset, draft, notes)
	const injectReviewDraft = revise ? anchorReviewDraft(reviewDraft) : undefined
	// 备料的提问和工具结果已用来生成笔记，不再作为第二份原文/设定传给落笔。
	// 首次定位本轮区间，之后的校正消息、返修现稿和更早会话保持原位。
	const explicitNotes = preset.blocks.some((b) => b.source === 'notes')
	let preparation: Set<AgentMessage> | undefined
	const result = await ctx.runRoleTurn({
		...common,
		allowedTools: [],
		writing: {
			...writing,
			inject(messages) {
				if (!preparation) {
					const task = messages.findLastIndex((m) => m.role === 'user')
					const start = messages
						.slice(0, task)
						.findLastIndex((m) => m.role === 'user')
					preparation = new Set(
						messages.slice(start, explicitNotes ? task : task - 1),
					)
				}
				const omit = preparation
				const base = messages.filter((m) => !omit.has(m))
				return writing.inject(
					injectReviewDraft ? injectReviewDraft(base) : base,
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
		signal?: AbortSignal
	},
): Promise<void> {
	const { workId, chapter, writerSession, revisionPrompt, signal } = input
	const current =
		ctx.project.store.getSession(writerSession.sessionId) ?? writerSession
	const { scenes } = await readChapterScripts(ctx.project, chapter)
	const result = await prepareWriterExecution(ctx, workId, chapter, current, {
		instruction: revisionPrompt,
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
			extra: { revisionPrompt },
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

		const finishWrite = (ran: boolean) => {
			const haltOutcome = checkStepGate(
				ctx,
				workId,
				evaluateChapterPlan(ctx.project, workId, chapter),
				'chapter_write',
				`chapter_write:${chapter.chapterId}`,
				chapter,
			)
			return { haltOutcome, ran, session: writerSession }
		}

		if (input.appliedReview) {
			requireReviewVersion(
				ctx.project.store.getChapter(workId, chapter.chapterId),
				input.appliedReview.inputRevision,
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

		const { scenes } = await readChapterScripts(ctx.project, chapter)
		const hasValidScript =
			scenes.length > 0 && scenes.every((scene) => scene.parsed.length > 0)
		if (!hasValidScript || (!willReuse && !writeResult?.delivered)) {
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
