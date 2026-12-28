import type {
	AgentMessage,
	AgentOptions,
	FinishTurn,
} from '@earendil-works/pi-agent-core'
import type {
	SystemMessage,
	TextContent,
	ToolResultMessage,
} from '@earendil-works/pi-ai'
import { createDisplayTextResolver } from '../domain/assets'
import type { CrewRole, DomainProject } from '../domain/project'
import { isChildSession } from '../domain/sessions'
import {
	deliveredPipelineResults,
	isReceipt,
	liveStart,
	openPipelineReplies,
	previousReceipts,
	readLocation,
	trimRepeatedReads,
} from './context-reads'
import { queuedInputId, rewriteMessage } from './session'
import {
	historySummaries,
	historySummary,
	persistCompactionEntry,
	pipelineInputs,
	storedMessageSeq,
} from './session-store'
import { producerState, workIndex } from './work-state'

// 汉字、假名、谚文一个字就要一个多 token，和西文放在一起按字符平均会低估好几倍。
const CJK =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu
const TOKENS_PER_CJK = 1.3
const CHARS_PER_TOKEN = 3

function textTokens(text: string) {
	const wide = text.match(CJK)?.length ?? 0
	return wide * TOKENS_PER_CJK + (text.length - wide) / CHARS_PER_TOKEN
}

const IMAGE_TOKENS_ESTIMATE = 1000
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000
const DEFAULT_SOFT_CLEANUP_RATIO = 0.65
const DEFAULT_COMPACTION_RATIO = 0.85
const DEFAULT_KEEP_RECENT_MESSAGES = 6
function isAllowedLlmRole(role: string): boolean {
	return (
		role === 'system' ||
		role === 'user' ||
		role === 'assistant' ||
		role === 'toolResult'
	)
}
const DEFAULT_TOOL_STUB_THRESHOLD_CHARS = 600

export interface RoleContextTransformOptions {
	project: DomainProject
	workId: string
	role: CrewRole
	sessionId: string
	chapterId?: string
	contextWindowTokens?: number | (() => number)
	keepRecentMessages?: number
	toolStubThresholdChars?: number
	softCleanupRatio?: number
	compactionRatio?: number
	summarizeOlderMessages?: (
		olderMessages: AgentMessage[],
		signal?: AbortSignal,
	) => Promise<string>
	/** 工具名 → 中文展示名；压缩摘要里只允许出现展示名，查不到则省略。 */
	toolDisplayLabel?: (toolName: string) => string | undefined
}

export interface WriterFinishTurnOptions {
	trial?: boolean
	validateAndSaveNvs: (
		text: string,
		signal?: AbortSignal,
	) => Promise<
		| undefined // 校验期间收到本轮纠正，交回 Pi 调度。
		| { ok: true; savedPath?: string }
		| { ok: false; errors: string[]; scenes?: string[] }
	>
	onSteerFix: (fixPrompt: string, signal?: AbortSignal) => void | Promise<void>
}

function countMessageBlocks(message: AgentMessage): {
	tokens: number
	images: number
} {
	let tokens = 0
	let images = 0
	const record = message as unknown as Record<string, unknown>
	const content = record.content

	if (typeof content === 'string') {
		tokens += textTokens(content)
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (!block || typeof block !== 'object') continue
			const typed = block as Record<string, unknown>
			switch (typed.type) {
				case 'text':
					if (typeof typed.text === 'string') {
						tokens += textTokens(typed.text)
					}
					break
				case 'thinking':
					if (typeof typed.thinking === 'string') {
						tokens += textTokens(typed.thinking)
					}
					break
				case 'toolCall':
					if (typeof typed.name === 'string') {
						tokens += textTokens(typed.name)
					}
					if (typed.arguments !== undefined) {
						tokens += textTokens(JSON.stringify(typed.arguments))
					}
					break
				case 'image':
					images += 1
					break
			}
		}
	}

	if (message.role === 'system' && message.sections) {
		for (const value of Object.values(message.sections)) {
			if (typeof value === 'string') {
				tokens += textTokens(value)
			}
		}
	}

	return { tokens, images }
}

function estimateTokensFromMessages(messages: readonly AgentMessage[]): number {
	let total = 0
	let totalImages = 0
	for (const message of messages) {
		const counts = countMessageBlocks(message)
		total += counts.tokens
		totalImages += counts.images
	}
	return Math.ceil(total) + totalImages * IMAGE_TOKENS_ESTIMATE
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function upsertDelimitedSection(
	text: string,
	tagName: string,
	body: string | null,
): string {
	const pattern = new RegExp(
		`\\n*<${escapeRegExp(tagName)}>[\\s\\S]*?<\\/${escapeRegExp(tagName)}>`,
		'g',
	)
	const stripped = text.replace(pattern, '').trimEnd()
	if (!body || body.trim().length === 0) {
		return stripped
	}
	const section = `<${tagName}>\n${body.trim()}\n</${tagName}>`
	return stripped.length > 0 ? `${stripped}\n\n${section}` : section
}

function updateSystemMessageSections(
	systemMessage: SystemMessage,
	updates: Array<{ tag: string; body: string | null }>,
): SystemMessage {
	if (typeof systemMessage.content === 'string') {
		let next = systemMessage.content
		for (const update of updates) {
			next = upsertDelimitedSection(next, update.tag, update.body)
		}
		return {
			...systemMessage,
			content: next,
		}
	}

	const blocks: TextContent[] = systemMessage.content.map((b) => ({ ...b }))
	for (const update of updates) {
		const tagPrefix = `<${update.tag}>`
		const idx = blocks.findIndex((b) => b.text.includes(tagPrefix))
		if (idx >= 0) {
			const updatedText = upsertDelimitedSection(
				blocks[idx].text,
				update.tag,
				update.body,
			)
			if (updatedText.length === 0) {
				blocks.splice(idx, 1)
			} else {
				blocks[idx] = { ...blocks[idx], text: updatedText }
			}
		} else if (update.body && update.body.trim().length > 0) {
			const section = `<${update.tag}>\n${update.body.trim()}\n</${update.tag}>`
			blocks.push({ type: 'text', text: section })
		}
	}

	return {
		...systemMessage,
		content: blocks,
	}
}

function buildRoleRulesBody(
	project: DomainProject,
	workId: string,
	role: CrewRole,
	chapterId?: string,
): string | null {
	const rules = project.store.listRoleRules(workId, {
		role,
		chapterId: chapterId ?? null,
		enabledOnly: true,
	})
	if (rules.length === 0) return null
	const lines = rules.map((rule, index) => {
		const scope = rule.scopeChapterId
			? `（仅限章节 ${rule.scopeChapterId}）`
			: ''
		return `${index + 1}. ${rule.text}${scope}`
	})
	return `当前生效的角色规则：\n${lines.join('\n')}`
}

/** 读完一大段剧本后，模型容易接着办更早的要求：把这一轮的原话放回末尾。 */
function currentRequest(messages: readonly AgentMessage[]) {
	const index = messages.findLastIndex((m) => m.role === 'user')
	const request = messages[index]
	if (
		request?.role !== 'user' ||
		historySummaries.has(request) ||
		pipelineInputs.has(request) ||
		queuedInputId(request)
	)
		return
	// A single adjacent tool exchange does not bury the question. Don't
	// quote selections or a truncated request as if they were instructions.
	if (messages.length - index <= 3) return
	const asked = request.content
	const text = (
		typeof asked === 'string'
			? asked
			: (asked ?? [])
					.map((block) => (block.type === 'text' ? block.text : ''))
					.join('\n')
	).trim()
	if (!text || text.length > 400 || text.startsWith('[会话上下文]')) return
	return `正在办的要求（之前的都已经答过）：${text}`
}

/** 流程建的会话里创作者也会来说话：看这一轮是谁说的，不看会话是谁建的。 */
const askedByCreator = (project: DomainProject, sessionId: string) =>
	project.database
		.prepare(
			"SELECT origin FROM session_entry WHERE session_id=? AND kind='message' AND actor='user' ORDER BY seq DESC LIMIT 1",
		)
		.get(sessionId)?.origin !== 'pipeline'

function appendState(
	messages: AgentMessage[],
	{ project, workId, role, sessionId }: RoleContextTransformOptions,
) {
	// 流程派的活已写明编号；创作者开口说的“第二章”要靠目录对上。
	// 编剧会话固定在一章，上下文版式由创作者的预设决定，不往里加。
	const producer = role === 'producer'
	if (role === 'writer') return
	const creator = askedByCreator(project, sessionId)
	if (!producer && !creator) return
	const last = messages.at(-1)
	if (last?.role !== 'user' && last?.role !== 'toolResult') return
	const text = [
		producer && producerState(project, workId),
		workIndex(project, workId),
		// 子助手的委托里可能附有原文，不能把它当成创作者的要求重述。
		last.role === 'toolResult' &&
			creator &&
			!isChildSession(sessionId) &&
			currentRequest(messages),
	]
		.filter(Boolean)
		.join('\n')
	if (!text) return
	const content =
		typeof last.content === 'string'
			? [{ type: 'text' as const, text: last.content }]
			: last.content
	messages[messages.length - 1] = rewriteMessage(last, [
		...content,
		{ type: 'text', text: `<current-state>\n${text}\n</current-state>` },
	])
}

/**
 * pi 按最近一次回复记下的用量算还能输出多少。前面的内容归档以后那个数偏大，
 * 会把输出额度压到一个 token，改按现存内容估算。
 */
export function anchorUsage<T extends AgentMessage>(messages: T[]): T[] {
	const index = messages.findLastIndex((m) => m.role === 'assistant')
	const last = messages[index]
	if (last?.role !== 'assistant') return messages
	const totalTokens = estimateTokensFromMessages(messages.slice(0, index + 1))
	if (last.usage.totalTokens <= totalTokens) return messages
	const anchored = messages.with(index, {
		...last,
		usage: {
			...last.usage,
			input: totalTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens,
		},
	})
	if (openPipelineReplies.has(last)) openPipelineReplies.add(anchored[index])
	return anchored
}

export function stubOldToolResults<T extends AgentMessage>(
	convo: T[],
	keepRecent: number,
	stubThresholdChars = DEFAULT_TOOL_STUB_THRESHOLD_CHARS,
): AgentMessage[] {
	const cutoff = Math.max(0, convo.length - keepRecent)
	return convo.map((msg, idx) => {
		if (
			idx >= cutoff ||
			msg.role !== 'toolResult' ||
			isReceipt(msg) ||
			msg.content.some((block) => block.type === 'image')
		) {
			return msg
		}
		let totalTextLen = 0
		for (const block of msg.content) {
			if (block.type === 'text') {
				totalTextLen += block.text.length
			}
		}
		if (totalTextLen <= stubThresholdChars) {
			return msg
		}
		const location = readLocation(msg)
		const stubBlock: TextContent = {
			type: 'text',
			text: `[已归档的较早工具结果：${msg.toolName}${location ? ` ${location}` : ''}，原长 ${totalTextLen} 字符；如需原文请重新读取]`,
		}
		const cloned: ToolResultMessage = {
			...msg,
			content: [stubBlock],
		}
		if (deliveredPipelineResults.has(msg)) deliveredPipelineResults.add(cloned)
		return cloned
	})
}

// A tool batch belongs to its preceding assistant, not to every earlier
// assistant that happened to use the same provider call ID.
function compactionSelection(
	convo: AgentMessage[],
	keepRecent: number,
	project: DomainProject,
) {
	const live = liveStart(convo)
	const receipts = previousReceipts(
		convo,
		live,
		(id) => project.store.getProposal(id)?.status === 'pending',
	)
	const cutoff = deliveredPipelineResults.has(convo[live - 1])
		? Math.max(live, convo.length - keepRecent)
		: convo.length - keepRecent
	const dropped = new Set<number>()
	for (let i = 0; i < cutoff; i++) {
		const message = convo[i]
		if (message.role === 'user' && i >= live && !historySummaries.has(message))
			continue
		let end = i + 1
		let retain = receipts.has(i)
		if (message.role === 'assistant') {
			while (convo[end]?.role === 'toolResult') {
				const result = convo[end++] as ToolResultMessage
				if (
					i >= live &&
					(isReceipt(result) ||
						readLocation(result) ||
						result.content.some((b) => b.type === 'image'))
				)
					retain = true
			}
		}
		if (end > cutoff) break
		if (!retain) for (let index = i; index < end; index++) dropped.add(index)
		i = end - 1
	}
	return dropped
}

function buildDeterministicDigest(
	olderMessages: readonly AgentMessage[],
	toolDisplayLabel?: (toolName: string) => string | undefined,
): string {
	const lines: string[] = []
	for (const msg of olderMessages) {
		if (msg.role === 'user') {
			const history = historySummaries.get(msg)
			if (history !== undefined) {
				lines.push(...history.split('\n'))
				continue
			}
			const pipeline = pipelineInputs.get(msg)
			if (pipeline !== undefined) {
				lines.push(`- 流程：${pipeline}`)
				continue
			}
			const text =
				typeof msg.content === 'string'
					? msg.content
					: msg.content
							.filter((b): b is TextContent => b.type === 'text')
							.map((b) => b.text)
							.join(' ')
			const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 120)
			if (snippet.length > 0) {
				lines.push(`- 用户：${snippet}`)
			}
		} else if (msg.role === 'assistant') {
			const toolLabels = [
				...new Set(
					msg.content
						.filter((b) => b.type === 'toolCall')
						.map((b) => toolDisplayLabel?.(b.name))
						.filter(
							(label): label is string =>
								typeof label === 'string' && label.length > 0,
						),
				),
			]
			const text = msg.content
				.filter((b): b is TextContent => b.type === 'text')
				.map((b) => b.text)
				.join(' ')
				.replace(/\s+/g, ' ')
				.trim()
				.slice(0, 120)
			const parts: string[] = []
			if (text.length > 0) parts.push(text)
			if (toolLabels.length > 0)
				parts.push(`调用工具：${toolLabels.join('、')}`)
			if (parts.length > 0) {
				lines.push(`- 助手：${parts.join(' | ')}`)
			}
		} else if (msg.role === 'toolResult') {
			const toolLabel = toolDisplayLabel?.(msg.toolName)
			const status = msg.isError ? '失败' : '成功'
			lines.push(
				toolLabel
					? `- 工具结果（${toolLabel}）：${status}`
					: `- 工具结果：${status}`,
			)
		}
	}
	if (lines.length === 0) {
		return `已压缩 ${olderMessages.length} 条较早消息。`
	}
	return lines.slice(-20).join('\n')
}

function compactionBoundary(
	project: DomainProject,
	sessionId: string,
	messages: readonly AgentMessage[],
	dropped: ReadonlySet<number>,
) {
	const seqs = new Set<number>()
	const inputs = new Set<string>()
	for (const index of dropped) {
		const message = messages[index]
		const seq = storedMessageSeq.get(message)
		if (seq !== undefined) seqs.add(seq)
		else {
			const id = queuedInputId(message)
			if (id) inputs.add(id)
		}
	}
	if (!seqs.size && !inputs.size) return
	const entries = project.store.listSessionEntries(sessionId)
	const baseline = entries.findLast((e) => e.kind === 'compaction')?.content
	const through = Number(baseline?.compactedUpToSeq ?? 0)
	const retained = new Set<number>(
		Array.isArray(baseline?.retainedSeqs) ? baseline.retainedSeqs : [],
	)
	let end = through
	const retainedSeqs: number[] = []
	// 逆序扫描：保留比已压缩回执更早落库、但不在摘要中的消息。
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]
		if (entry.kind !== 'message' && entry.kind !== 'tool') continue
		if (entry.seq <= through && !retained.has(entry.seq)) continue
		if (seqs.has(entry.seq) || inputs.has(entry.entryId))
			end = Math.max(end, entry.seq)
		else if (entry.seq <= end) retainedSeqs.push(entry.seq)
	}
	if (end > through || retainedSeqs.length < retained.size)
		return { compactedUpToSeq: end, retainedSeqs }
}

export function createRoleContextTransform(
	options: RoleContextTransformOptions,
): NonNullable<AgentOptions['transformContext']> {
	const configuredWindow = options.contextWindowTokens
	const resolveWindowTokens: () => number =
		typeof configuredWindow === 'function'
			? configuredWindow
			: () => configuredWindow ?? DEFAULT_CONTEXT_WINDOW_TOKENS
	const softCleanupRatio =
		options.softCleanupRatio ?? DEFAULT_SOFT_CLEANUP_RATIO
	const compactionRatio = options.compactionRatio ?? DEFAULT_COMPACTION_RATIO
	const keepRecent = Math.max(
		1,
		options.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES,
	)
	const stubThresholdChars =
		options.toolStubThresholdChars ?? DEFAULT_TOOL_STUB_THRESHOLD_CHARS

	return async (messages, signal) => {
		const rawWindowTokens = resolveWindowTokens()
		const windowTokens =
			Number.isFinite(rawWindowTokens) && rawWindowTokens > 0
				? rawWindowTokens
				: DEFAULT_CONTEXT_WINDOW_TOKENS
		const softTokens = Math.floor(windowTokens * softCleanupRatio)
		const hardTokens = Math.floor(windowTokens * compactionRatio)
		const llmMessages = messages.filter((msg) => isAllowedLlmRole(msg.role))

		// 2. Dynamic role rules in the leading system message.
		const rulesBody = buildRoleRulesBody(
			options.project,
			options.workId,
			options.role,
			options.chapterId,
		)
		const sectionUpdates: Array<{ tag: string; body: string | null }> = [
			{ tag: 'role-rules', body: rulesBody },
		]

		let leadingSystemCount = 0
		while (
			leadingSystemCount < llmMessages.length &&
			llmMessages[leadingSystemCount].role === 'system'
		) {
			leadingSystemCount += 1
		}

		const leadingSystem: SystemMessage[] = []
		if (leadingSystemCount > 0) {
			const firstSystem = llmMessages[0] as SystemMessage
			leadingSystem.push(
				updateSystemMessageSections(firstSystem, sectionUpdates),
			)
			for (let i = 1; i < leadingSystemCount; i += 1) {
				leadingSystem.push(llmMessages[i] as SystemMessage)
			}
		} else if (rulesBody) {
			leadingSystem.push(
				updateSystemMessageSections(
					{
						role: 'system',
						content: '',
						timestamp: Date.now(),
					},
					sectionUpdates,
				),
			)
		}

		const original = llmMessages.slice(leadingSystemCount)
		let convo = trimRepeatedReads(original, stubThresholdChars)
		let working: AgentMessage[] = [...leadingSystem, ...convo]
		if (convo !== original) working = anchorUsage(working)
		let tokens = estimateTokensFromMessages(working)

		// 3. Tier 1: Soft cleanup of older verbose tool results.
		if (tokens > softTokens && (convo === original || tokens > hardTokens)) {
			const answered = convo.findLastIndex((m) => m.role === 'assistant')
			convo = stubOldToolResults(
				convo,
				Math.max(keepRecent, convo.length - answered),
				stubThresholdChars,
			)
			working = anchorUsage([...leadingSystem, ...convo])
			tokens = estimateTokensFromMessages(working)
		}

		// 单个结果就占去大半时（长卷核读汇总），模型读过一遍就归档，留出写的余地。
		if (tokens > hardTokens) {
			const answered = convo.findLastIndex((m) => m.role === 'assistant')
			convo = stubOldToolResults(
				convo,
				convo.length - answered,
				stubThresholdChars,
			)
			working = anchorUsage([...leadingSystem, ...convo])
			tokens = estimateTokensFromMessages(working)
		}

		// 4. Tier 2: Hard compaction when still above compaction ratio.
		if (tokens > hardTokens) {
			const dropped = compactionSelection(convo, keepRecent, options.project)
			if (
				dropped.size &&
				!(
					dropped.size === 1 &&
					dropped.has(0) &&
					historySummaries.has(convo[0])
				)
			) {
				const olderMessages = convo.filter((_, index) => dropped.has(index))
				const tailMessages = convo.filter((_, index) => !dropped.has(index))
				// 摘要既喂回模型上下文也入库下发，先过一遍展示名净化：
				// 摘要里只允许出现中文展示名，绝不带内部编号/资产键原文。
				const resolveDisplayText = createDisplayTextResolver(
					options.project,
					options.workId,
				)
				const rawSummary = options.summarizeOlderMessages
					? await options.summarizeOlderMessages(olderMessages, signal)
					: buildDeterministicDigest(olderMessages, options.toolDisplayLabel)
				const summary = resolveDisplayText(rawSummary)
				signal?.throwIfAborted()

				// 软清理会替换工具正文；以替换前的消息身份记录压缩边界。
				const boundary = compactionBoundary(
					options.project,
					options.sessionId,
					original,
					dropped,
				)
				if (boundary)
					persistCompactionEntry(options.project, options.sessionId, {
						summary,
						...boundary,
						droppedCount: olderMessages.length,
					})

				working = anchorUsage([
					...leadingSystem,
					historySummary(summary, Date.now()),
					...tailMessages,
				])
			}
		}

		// 状态每次请求都会变，附在最后一条消息上才不会让前面的提示缓存失效。
		appendState(working, options)
		return working
	}
}

export function createWriterScriptFinishTurnHook(
	options: WriterFinishTurnOptions,
): FinishTurn {
	const invalidOutputs = new Set<string>()

	return async (turn, signal) => {
		signal?.throwIfAborted()
		if (
			turn.message.stopReason === 'error' ||
			turn.message.stopReason === 'aborted'
		) {
			return undefined
		}
		const hasToolCalls =
			turn.toolResults.length > 0 ||
			turn.message.content.some((block) => block.type === 'toolCall')
		if (hasToolCalls) {
			return undefined
		}

		const text = turn.message.content
			.filter((block): block is TextContent => block.type === 'text')
			.map((block) => block.text)
			.join('\n')
			.trim()

		if (text.length === 0) {
			return undefined
		}

		const validation = await options.validateAndSaveNvs(text, signal)
		signal?.throwIfAborted()
		if (!validation) return
		if (validation.ok) {
			invalidOutputs.clear()
			return { action: 'end' }
		}

		// Only repeated invalid output is stalled. Distinct corrections never consume a quota.
		if (options.trial || invalidOutputs.has(text)) {
			return { action: 'end' }
		}
		invalidOutputs.add(text)

		const errorLines = validation.errors.map(
			(err, index) => `${index + 1}. ${err}`,
		)
		const fixPrompt = validation.scenes?.length
			? `剧本校验未通过，合格的场次已保留。请只输出下列部分的完整内容（每场从 scene 行开始；重写的场次 source 范围不变），不要输出其他场次：\n${validation.scenes.join('\n')}\n\n校验错误：\n${errorLines.join('\n')}`
			: `剧本校验未通过，请根据以下错误直接输出修正后的完整 .nvs 剧本：\n${errorLines.join('\n')}`
		await options.onSteerFix(fixPrompt, signal)
		return { action: 'continue' }
	}
}
