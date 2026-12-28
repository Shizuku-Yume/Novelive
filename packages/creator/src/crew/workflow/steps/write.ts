import { randomUUID } from 'node:crypto'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { ChapterRef } from '@novelive/format/model'
import {
	continuationEntries,
	loadSessionMessages,
	looksLikeScriptText,
	queuedInputId,
} from '../../../agent-runtime'
import {
	type WriterComparison,
	type WriterPreset,
	writerPreparationTools,
} from '../../../contract/writer'
import {
	anchorDisplayLabel,
	chapterHeading,
	resolveInheritedAssetRegistry,
} from '../../../domain/assets'
import { executionReturn } from '../../../domain/decisions'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
	type SessionRecord,
} from '../../../domain/project'
import { adoptedSamplePrompt } from '../../../domain/sample'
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
import { chapterScriptText } from './brief'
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
	preview?: boolean
	inputHash?: string
	inputRef?: import('../../../contract/refs').InputRef
	signal?: AbortSignal
	onPhase?: (phase: 'preparing' | 'writing') => void
	onUsage?: (turn: number, input: number, output: number) => void
}
export type PreparedWriterExecution = Awaited<
	ReturnType<typeof prepareWriterExecution>
>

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

export async function writerToolContext(
	ctx: StepExecutionContext,
	{ workId, volumeId }: ChapterRef,
	sessionId: string,
) {
	const { project, options } = ctx
	return options.toolContextFactory
		? await options.toolContextFactory({
				project,
				workId,
				volumeId,
				role: 'writer',
				sessionId,
			})
		: { project, workId, volumeId }
}

export async function presetFor(
	ctx: StepExecutionContext,
	workId: string,
	baseCtx: Awaited<ReturnType<typeof writerToolContext>>,
) {
	const prefs = preferences(ctx.project, workId)
	return selectedPreset(
		await ctx.options.readWriterCatalog?.(),
		prefs.writerPresetId,
		prefs.writerOverride,
		await baseCtx.writerConfigStore?.read(),
	)
}

// 只交接带本章出处的短注。备料全文和试写不进入导演会话。
function stageNotes(notes: string, ids: string[]) {
	const cues: string[] = []
	for (const line of notes.split('\n')) {
		const cue = /^\[演出 (p\d+)\]\s*(\S.{0,119})$/u.exec(line.trim())
		if (cue && ids.includes(cue[1])) cues.push(`${cue[1]}：${cue[2]}`)
	}
	return cues
}

export async function prepareWriterExecution(
	ctx: StepExecutionContext,
	workId: string,
	chapter: ChapterRecord,
	writerSession: SessionRecord,
	request: WriterRequest = {},
) {
	const { project, runtime } = ctx
	const ref: ChapterRef = {
		workId,
		volumeId: chapter.volumeId,
		chapterId: chapter.chapterId,
	}

	const baseCtx = await writerToolContext(ctx, ref, writerSession.sessionId)

	const { signal, sceneId } = request
	const excerpt = Boolean(
		request.preview && request.sourceIds && !sceneId && !request.instruction,
	)
	const preset = request.preset ?? (await presetFor(ctx, workId, baseCtx))
	const { style, constraints, replacements } = preset.writerSettings
	const draft = await buildWriterDraftContext(project, {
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
		excerpt,
	})
	const knownCharacterIds = excerpt
		? undefined
		: new Set(draft.revealedCharacterIds)
	const sample =
		!request.preview && !sceneId && !request.sourceIds
			? await adoptedSamplePrompt(project, chapter, baseCtx.creationDefaults)
			: undefined
	const userPrompt = [draft.userPrompt, sample, request.instruction]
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

	const { sessionId } = writerSession
	const isCorrection = (message: AgentMessage | undefined) => {
		const id = message?.role === 'user' && queuedInputId(message)
		return Boolean(
			id &&
				project.database
					.prepare('SELECT effective_at FROM session_entry WHERE entry_id=?')
					.get(id)?.effective_at === 'next_turn',
		)
	}
	const hasCorrection = () =>
		isCorrection(runtime.registry.get(sessionId)?.agent.peekQueuedMessages()[0])
	const lastReplyId = () =>
		project.database
			.prepare(`SELECT entry_id FROM session_entry
		WHERE session_id=? AND task_id=? AND actor='assistant' AND kind='message'
		AND json_extract(content_json,'$.message.stopReason')='stop' ORDER BY seq DESC LIMIT 1`)
			.get(sessionId, taskId)?.entry_id
	const superseded = new Error('落笔时收到本轮纠正')
	let recovering: AgentMessage[] | undefined
	let rebuilding = false
	let saved:
		| Pick<WriterDraftSaveResult, 'chapterId' | 'sceneIds' | 'revision'>
		| undefined
	let comparison: WriterComparison | undefined
	let issues: string[] = []
	const validate = createWriterChapterDraftHook({
		project,
		ref,
		expectedRevision: chapter.revision,
		hasCorrection,
		rebuilding: () => rebuilding,
		onRecord: (writingRevision, sceneIds) => {
			// 与剧本同一事务记下写回版本。还有插话时，这只是现稿，不是最终交付。
			// 等章节锁时才到的纠正也先处理。抛出后本场的文件和版本一起回滚。
			if (hasCorrection()) throw superseded
			progress.writingRevision = writingRevision
			if (sceneIds) progress.heldReplyIds = []
			const session = project.store.getSession(sessionId) ?? writerSession
			project.store.updateSessionStatus(sessionId, session.status, {
				progress: {
					...progress,
					phase: 'writing',
					notesRef,
					writingRevision,
					...(sceneIds ? { savedReplyId: lastReplyId(), sceneIds } : {}),
				},
			})
		},
		customMarks: baseCtx.customMarks,
		knownCharacterIds,
		knownAssetIds,
		replacements,
		sceneId,
		paragraphIds: draft.chapterParagraphIds ?? draft.paragraphIds,
		paragraphTexts: draft.paragraphTexts,
		context: draft.previousTail,
		trial: request.preview && !request.instruction,
		excerpt,
		onInvalid: (errors, keepScenes) => {
			issues = errors
			// Record only replies that actually contributed to the partial draft. A
			// correction can arrive before, during, or after validation of a reply.
			const reply = lastReplyId()
			if (!keepScenes) progress.heldReplyIds = []
			else if (
				typeof reply === 'string' &&
				progress.heldReplyIds.at(-1) !== reply
			)
				progress.heldReplyIds.push(reply)
			const session = project.store.getSession(sessionId) ?? writerSession
			project.store.updateSessionStatus(sessionId, session.status, {
				progress: { ...progress, phase: 'writing', notesRef },
			})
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
			if (recovering) recovering.push(msg)
			else runtime.registry.steer(sessionId, msg)
		},
		onSaved: (value) => {
			saved = value
		},
	})

	const semanticInput = {
		preset,
		systemAddendum: draft.systemAddendum,
		source: draft.source,
		bible: draft.bible,
		context: draft.context,
		userPrompt,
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
	if (
		resume &&
		typeof point.writingRevision === 'number' &&
		point.writingRevision !== chapter.revision
	)
		throw new DomainProjectError(
			'conflict',
			'本章剧本已变化，请核对现稿后再继续落笔。',
		)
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
		heldReplyIds:
			resume && Array.isArray(point.heldReplyIds)
				? (point.heldReplyIds as string[])
				: [],
		inputKey: key,
		semanticKey,
		writingRevision: chapter.revision,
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
			excerpt
				? '试写片段原文：'
				: `请为「${chapter.title}」（${chapter.chapterId}）备料，输出带段落出处的工作笔记，供你接着写剧本用。本章原文、已揭示设定与上一章结尾都已附在下面，不用重读；角色规则和文风配置也已经生效，不用查。只在需要核对其他章节时才调用工具：前文某句话、某个词当时怎么写的，用 script_search 查，不必读整章。笔记只记写作时容易出错的地方：分场思路、说话人与称呼、伏笔和跨章呼应、容易误译的术语，不要复述剧情。`,
			!request.preview &&
				'遇到需要导演留意的反应、视角或刻意留白时，单独写一行「[演出 p0003] 这里先让观众看听者的反应，别抢在他开口前揭底」。用实际段号，每条不超过 120 字，只说观众此刻应该注意什么，不写技术参数。没有就省略。',
			draft.source,
			draft.bible,
			draft.previousTail,
			sample,
			request.instruction,
		]
			.filter(Boolean)
			.join('\n\n')
		request.onPhase?.('preparing')
		const prep = await ctx.runRoleTurn({
			...common,
			preparation: excerpt ? 'excerpt' : 'chapter',
			initialMessages: [],
			allowedTools: excerpt
				? []
				: (preset.preparationTools ?? writerPreparationTools),
			prompt: {
				text: preparationPrompt,
				displaySummary: `为${chapterHeading(chapter)}备料`,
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
	const writing = {
		...composeWriting(preset, draft, notes),
		async recover(
			turn: Parameters<typeof validate>[0],
			correctionPending: boolean,
		) {
			if (
				point?.savedReplyId &&
				point.savedReplyId === lastReplyId() &&
				Array.isArray(point.sceneIds)
			) {
				saved = {
					chapterId: chapter.chapterId,
					sceneIds: point.sceneIds,
					revision: chapter.revision,
				}
				return
			}
			// 末条回复可能只是补场。沿接续链重做本地校验，先还原保留场次，
			// 再按原文范围合并末条回复，避免把补场当成整章自动扩展出处。
			recovering = turn.context.messages
			try {
				if (progress.heldReplyIds.length) {
					const held = new Set(progress.heldReplyIds)
					// A pending correction skips the last response as a final submission,
					// but that response may itself be the last validated partial draft.
					if (!correctionPending) held.delete(String(lastReplyId()))
					const entries = project.store.sessions
						.listTaskMessages(sessionId, taskId)
						.filter((entry) => held.has(entry.entryId))
					rebuilding = true
					for (const message of await loadSessionMessages(project, entries)) {
						if (message.role === 'assistant')
							await validate({ ...turn, message }, signal)
					}
					rebuilding = false
				}
				if (!correctionPending) await validate(turn, signal)
			} finally {
				recovering = undefined
			}
		},
	}
	// 旧预设默认带一次笔记；显式来源（含关闭）完全交给预设编排。
	const initialMessages = steers
	if (!preset.blocks.some((b) => b.source === 'notes'))
		initialMessages.unshift({
			role: 'user',
			content: `### 本轮备料笔记\n${notes}`,
			timestamp: Date.now(),
		})
	request.onPhase?.('writing')
	const result = await ctx.runRoleTurn({
		...common,
		initialMessages,
		allowedTools: [],
		writing,
		async finishTurn(turn, turnSignal) {
			// 当前纠正先交给模型；之后再做的要求先保留本轮合格稿。即使在
			// 保存时才收到插话，也让 Pi 自行排空两条队列，不能以 end 截断。
			saved = undefined
			comparison = undefined
			if (hasCorrection()) return
			try {
				const decision = await validate(turn, turnSignal)
				if (decision?.action === 'continue') return decision
			} catch (error) {
				if (error !== superseded) throw error
			}
		},
		prompt: {
			text: userPrompt,
			displaySummary: request.preview
				? sceneId
					? '改写所选场次'
					: '试写一段剧本'
				: `创作${chapterHeading(chapter)}剧本`,
		},
		systemAddendum: draft.systemAddendum,
		checkpoint: () => {
			if (saved) {
				requireReviewVersion(
					project.store.getChapter(workId, chapter.chapterId),
					saved.revision,
				)
				project.store.markSessionSteered(sessionId, false)
			}
			return {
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
								stageNotes: stageNotes(notes, draft.paragraphIds),
								validatedOutputRef: {
									chapterId: saved.chapterId,
									sceneIds: saved.sceneIds,
									revision: saved.revision,
								},
							}
						: {}),
				},
				inputHash: saved ? (request.inputHash ?? null) : null,
			}
		},
	})
	request.onUsage?.(2, result.usage.input, result.usage.output)
	signal?.throwIfAborted()
	return { delivered: Boolean(saved), comparison }
}

const revisionTools = [
	'craft_read',
	'edit_scene',
	'source_read',
	'source_search',
	'bible_read',
	'bible_search',
	'script_read_chapter',
	'script_search',
] as const

/** 按意见改现稿里的句子，不重新备料，也不重写整章。返回改后的版本与编剧的说明。 */
export async function runWriterRevision(
	ctx: StepExecutionContext,
	input: {
		workId: string
		chapter: ChapterRecord
		writerSession: SessionRecord
		revisionPrompt: string
		gateReturn?: { decisionId: string; reason?: string }
		signal?: AbortSignal
	},
): Promise<{ revision: number; reply: string }> {
	const { workId, chapter, writerSession, revisionPrompt, gateReturn, signal } =
		input
	const { project } = ctx
	const { chapterId, volumeId } = chapter
	const ref: ChapterRef = { workId, volumeId, chapterId }
	const baseCtx = await writerToolContext(ctx, ref, writerSession.sessionId)
	const { writerSettings } = await presetFor(ctx, workId, baseCtx)
	const draft = await buildWriterDraftContext(project, {
		...ref,
		revision: true,
		creationDefaults: baseCtx.creationDefaults,
		customMarks: baseCtx.customMarks && Array.from(baseCtx.customMarks),
		writerStyle: writerSettings.style,
		writerConstraints: writerSettings.constraints,
	})
	const inputHash = await computeWorkflowStepHash(ctx, {
		workId,
		stepId: 'chapter_write',
		chapterId,
		volumeId,
		role: 'writer',
		plan: evaluateChapterPlan(project, workId, chapter),
		...(gateReturn ? {} : { extra: { revisionPrompt } }),
	})
	const result = await ctx.runRoleTurn({
		project,
		runtime: ctx.runtime,
		workId,
		volumeId,
		session: project.store.getSession(writerSession.sessionId) ?? writerSession,
		chapterId,
		initialMessages: [],
		allowedTools: revisionTools,
		systemAddendum: draft.systemAddendum,
		prompt: {
			text: [
				`请按意见修改章节「${chapter.title}」（${chapterId}）的现稿。`,
				revisionPrompt,
				'只改意见涉及的句子：用 edit_scene 的 replace_lines，同一场的修改合并成一次，各场在同一轮里一起提交；整场都要重写时才用 replace_scene。原文、设定和现稿都附在下面，不用重读。认为某条不该改就不改，最后用一两句话说明改了什么、哪条没改和原因。',
				await chapterScriptText(project, ref),
				draft.bible,
				`### 本章原文\n${draft.source}`,
			].join('\n\n'),
			displaySummary: gateReturn?.reason
				? `创作者退回意见：${gateReturn.reason}`
				: '按审校意见修改剧本',
		},
		checkpoint: async () => {
			const { chapter: saved } = await readChapterScripts(project, ref)
			return {
				status: 'done',
				inputHash,
				progress: {
					...(gateReturn
						? { gateReturnDecisionId: gateReturn.decisionId }
						: {}),
					phase: 'validated',
					validatedOutputRef: {
						chapterId,
						sceneIds: saved.sceneIds,
						revision: project.store.getChapter(workId, chapterId)?.revision,
					},
				},
			}
		},
		signal,
	})
	return {
		revision:
			project.store.getChapter(workId, chapterId)?.revision ?? chapter.revision,
		reply: result.lastAssistantMessage
			? extractTextFromAssistantMessage(result.lastAssistantMessage)
			: '',
	}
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
	try {
		const result = await prepareWriterExecution(
			ctx,
			chapter.workId,
			chapter,
			session,
			{ ...request, preview: true },
		)
		if (!result.comparison) throw new Error('编剧没有返回可校验的文本。')
		return result.comparison
	} finally {
		// 主动取消的试写没有待恢复的制作任务。保留会话与用量，但不挂起编剧。
		if (request.signal?.aborted) {
			ctx.project.store.updateSessionStatus(session.sessionId, 'idle')
			ctx.runtime.publishWorkRoleSummary(chapter.workId)
		}
	}
}

// 审稿或后面的步骤开始过，说明本章初稿已经写完：继续制作一律沿用现稿，
// 只有创作者明确要求重做或返修才改写。
function draftSettled(ctx: StepExecutionContext, chapter: ChapterRecord) {
	if (!ctx.reuseReviewedWrite) return false
	return Boolean(
		ctx.project.database
			.prepare(`SELECT 1 FROM workflow_step_state WHERE work_id=? AND scope_id=?
			AND step_id IN ('chapter_review','chapter_direct','chapter_paint')`)
			.get(chapter.workId, chapter.chapterId),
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
			(draftSettled(ctx, chapter) && (await hasScript()))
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
