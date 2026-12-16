import type {
	AgentMessage,
	AgentOptions,
	FinishTurn,
} from '@earendil-works/pi-agent-core'
import type {
	SystemMessage,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from '@earendil-works/pi-ai'
import { createDisplayTextResolver } from '../domain/assets'
import type { CrewRole, DomainProject } from '../domain/project'
import { persistCompactionEntry } from './session-store'

const CHARS_PER_TOKEN = 2.5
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
const COMPACTION_SUMMARY_PREFIX = '[早期对话摘要]\n'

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
	getProducerStateSnapshot?: () => string | Promise<string>
	summarizeOlderMessages?: (
		olderMessages: AgentMessage[],
		signal?: AbortSignal,
	) => Promise<string>
	/** 工具名 → 中文展示名；压缩摘要里只允许出现展示名，查不到则省略。 */
	toolDisplayLabel?: (toolName: string) => string | undefined
}

export interface WriterFinishTurnOptions {
	trial?: boolean
	reviewInstruction?: string
	validateAndSaveNvs: (
		text: string,
		signal?: AbortSignal,
	) => Promise<
		{ ok: true; savedPath?: string } | { ok: false; errors: string[] }
	>
	onSteerFix: (fixPrompt: string, signal?: AbortSignal) => void | Promise<void>
}

function countMessageBlocks(message: AgentMessage): {
	chars: number
	images: number
} {
	let chars = 0
	let images = 0
	const record = message as unknown as Record<string, unknown>
	const content = record.content

	if (typeof content === 'string') {
		chars += content.length
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (!block || typeof block !== 'object') continue
			const typed = block as Record<string, unknown>
			switch (typed.type) {
				case 'text':
					if (typeof typed.text === 'string') {
						chars += typed.text.length
					}
					break
				case 'thinking':
					if (typeof typed.thinking === 'string') {
						chars += typed.thinking.length
					}
					break
				case 'toolCall':
					if (typeof typed.name === 'string') {
						chars += typed.name.length
					}
					if (typed.arguments !== undefined) {
						chars += JSON.stringify(typed.arguments).length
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
				chars += value.length
			}
		}
	}

	return { chars, images }
}

export function estimateMessageChars(message: AgentMessage): number {
	return countMessageBlocks(message).chars
}

export function estimateTokensFromMessages(
	messages: readonly AgentMessage[],
): number {
	let totalChars = 0
	let totalImages = 0
	for (const message of messages) {
		const counts = countMessageBlocks(message)
		totalChars += counts.chars
		totalImages += counts.images
	}
	return (
		Math.ceil(totalChars / CHARS_PER_TOKEN) +
		totalImages * IMAGE_TOKENS_ESTIMATE
	)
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
		...(chapterId ? { chapterId } : {}),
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

function buildDefaultProducerSnapshot(
	project: DomainProject,
	workId: string,
): string {
	const work = project.store.getWork(workId)
	const chapters = project.store.listChapters(workId)
	const sessions = project.store.listSessions(workId)
	const pendingProposals = project.store.listProposals(workId, {
		status: 'pending',
	})

	const statusCounts = new Map<string, number>()
	for (const ch of chapters) {
		statusCounts.set(ch.status, (statusCounts.get(ch.status) ?? 0) + 1)
	}
	const chapterSummary =
		chapters.length === 0
			? '暂无章节'
			: `${chapters.length} 章（${Array.from(statusCounts.entries())
					.map(([k, v]) => `${k}:${v}`)
					.join('，')}）`

	const activeSessions = sessions.filter(
		(s) =>
			s.status === 'running' ||
			s.status === 'waiting_confirm' ||
			s.status === 'interrupted' ||
			s.status === 'error',
	)
	const sessionSummary =
		activeSessions.length === 0
			? '无进行中或异常会话'
			: activeSessions
					.slice(-6)
					.map((s) => `${s.role}[${s.anchorKind}:${s.anchorId}]=${s.status}`)
					.join('；')

	const proposalSummary =
		pendingProposals.length === 0
			? '0 项待确认提案'
			: `${pendingProposals.length} 项待确认提案（${pendingProposals
					.slice(0, 4)
					.map((p) => p.actionKind)
					.join('、')}）`

	const lines = [
		`作品：${work ? `${work.title}（status=${work.status}, rev=${work.revision}）` : workId}`,
		`章节概览：${chapterSummary}`,
		`成员状态：${sessionSummary}`,
		`待处理确认：${proposalSummary}`,
	]
	return lines.join('\n')
}

function stubOldToolResults(
	convo: AgentMessage[],
	keepRecent: number,
	stubThresholdChars: number,
): AgentMessage[] {
	const cutoff = Math.max(0, convo.length - keepRecent)
	return convo.map((msg, idx) => {
		if (idx >= cutoff || msg.role !== 'toolResult') {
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
		const nonTextBlocks = msg.content.filter((block) => block.type !== 'text')
		const stubBlock: TextContent = {
			type: 'text',
			text: `[已归档的较早工具结果：${msg.toolName}，原长 ${totalTextLen} 字符；如需原文请重新读取]`,
		}
		const cloned: ToolResultMessage = {
			...msg,
			content: [stubBlock, ...nonTextBlocks],
		}
		return cloned
	})
}

function findSafeCompactionSplitIndex(
	convo: AgentMessage[],
	keepRecent: number,
): number {
	let splitIndex = Math.max(0, convo.length - keepRecent)
	if (splitIndex <= 0) return 0

	// Never split an assistant toolCall message from its subsequent toolResult messages.
	let changed = true
	while (changed && splitIndex > 0) {
		changed = false
		while (splitIndex > 0 && convo[splitIndex].role === 'toolResult') {
			splitIndex -= 1
			changed = true
		}

		const tailToolResultIds = new Set<string>()
		for (let i = splitIndex; i < convo.length; i += 1) {
			const msg = convo[i]
			if (msg.role === 'toolResult') {
				tailToolResultIds.add(msg.toolCallId)
			}
		}

		if (tailToolResultIds.size > 0) {
			for (let i = splitIndex - 1; i >= 0; i -= 1) {
				const msg = convo[i]
				if (msg.role !== 'assistant') continue
				const hasMatchingCall = msg.content.some(
					(block) =>
						block.type === 'toolCall' && tailToolResultIds.has(block.id),
				)
				if (hasMatchingCall) {
					splitIndex = i
					changed = true
					break
				}
			}
		}
	}

	return splitIndex
}

function buildDeterministicDigest(
	olderMessages: readonly AgentMessage[],
	toolDisplayLabel?: (toolName: string) => string | undefined,
): string {
	const lines: string[] = []
	for (const msg of olderMessages) {
		if (msg.role === 'user') {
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
	const maxLines = 20
	if (lines.length > maxLines) {
		return [
			...lines.slice(0, maxLines),
			`...（共压缩 ${olderMessages.length} 条消息）`,
		].join('\n')
	}
	return lines.join('\n')
}

function isSyntheticSummaryMessage(message: AgentMessage): boolean {
	if (message.role !== 'user') return false
	if (typeof message.content === 'string') {
		return message.content.startsWith(COMPACTION_SUMMARY_PREFIX)
	}
	return (
		message.content.length > 0 &&
		message.content[0].type === 'text' &&
		message.content[0].text.startsWith(COMPACTION_SUMMARY_PREFIX)
	)
}

function readLatestCompactedUpToSeq(
	project: DomainProject,
	sessionId: string,
): number {
	const session = project.store.getSession(sessionId)
	if (!session) return 0
	const entries = project.store.listSessionEntries(sessionId)
	let latestCompactionSeq = -1
	let baselineCompactedUpToSeq = 0
	for (const entry of entries) {
		if (entry.kind !== 'compaction') continue
		const { summary, compactedUpToSeq } = entry.content
		if (
			typeof summary === 'string' &&
			typeof compactedUpToSeq === 'number' &&
			entry.seq > latestCompactionSeq
		) {
			latestCompactionSeq = entry.seq
			baselineCompactedUpToSeq = compactedUpToSeq
		}
	}
	return baselineCompactedUpToSeq
}

function resolveCompactedUpToSeq(
	project: DomainProject,
	sessionId: string,
	olderMessages: readonly AgentMessage[],
	baselineCompactedUpToSeq: number,
): number {
	const entries = project.store.listSessionEntries(sessionId)
	const eligible = entries
		.filter(
			(entry) =>
				entry.seq > baselineCompactedUpToSeq &&
				(entry.kind === 'message' || entry.kind === 'tool'),
		)
		.sort((a, b) => a.seq - b.seq)
	const realDroppedCount = olderMessages.filter(
		(msg) => !isSyntheticSummaryMessage(msg),
	).length
	if (realDroppedCount <= 0 || eligible.length === 0) {
		return baselineCompactedUpToSeq
	}
	const targetIdx = Math.min(realDroppedCount, eligible.length) - 1
	return eligible[targetIdx].seq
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

	const baselineCompactedUpToSeq = readLatestCompactedUpToSeq(
		options.project,
		options.sessionId,
	)
	let lastPersistedCompactedUpToSeq = baselineCompactedUpToSeq

	return async (messages, signal) => {
		const rawWindowTokens = resolveWindowTokens()
		const windowTokens =
			Number.isFinite(rawWindowTokens) && rawWindowTokens > 0
				? rawWindowTokens
				: DEFAULT_CONTEXT_WINDOW_TOKENS
		const softTokens = Math.floor(windowTokens * softCleanupRatio)
		const hardTokens = Math.floor(windowTokens * compactionRatio)
		const llmMessages = messages.filter((msg) => isAllowedLlmRole(msg.role))

		// 2. Dynamic role rules + producer state snapshot in leading system message.
		const rulesBody = buildRoleRulesBody(
			options.project,
			options.workId,
			options.role,
			options.chapterId,
		)
		const stateBody =
			options.role === 'producer'
				? options.getProducerStateSnapshot
					? await options.getProducerStateSnapshot()
					: buildDefaultProducerSnapshot(options.project, options.workId)
				: null

		const sectionUpdates: Array<{ tag: string; body: string | null }> = [
			{ tag: 'role-rules', body: rulesBody },
			{ tag: 'current-state', body: stateBody },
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
		} else if (rulesBody || stateBody) {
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

		let convo = llmMessages.slice(leadingSystemCount)
		let working: AgentMessage[] = [...leadingSystem, ...convo]

		// 3. Tier 1: Soft cleanup of older verbose tool results.
		if (estimateTokensFromMessages(working) > softTokens) {
			convo = stubOldToolResults(convo, keepRecent, stubThresholdChars)
			working = [...leadingSystem, ...convo]
		}

		// 4. Tier 2: Hard compaction when still above compaction ratio.
		if (estimateTokensFromMessages(working) > hardTokens) {
			const splitIndex = findSafeCompactionSplitIndex(convo, keepRecent)
			if (splitIndex > 0) {
				const olderMessages = convo.slice(0, splitIndex)
				const tailMessages = convo.slice(splitIndex)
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

				const session = options.project.store.getSession(options.sessionId)
				if (session) {
					const targetSeq = resolveCompactedUpToSeq(
						options.project,
						options.sessionId,
						olderMessages,
						baselineCompactedUpToSeq,
					)
					if (targetSeq > lastPersistedCompactedUpToSeq) {
						lastPersistedCompactedUpToSeq = targetSeq
						persistCompactionEntry(options.project, options.sessionId, {
							summary,
							compactedUpToSeq: targetSeq,
							droppedCount: olderMessages.length,
						})
					}
				}

				const summaryUserMessage: UserMessage = {
					role: 'user',
					content: [
						{
							type: 'text',
							text: `${COMPACTION_SUMMARY_PREFIX}${summary}`,
						},
					],
					timestamp: Date.now(),
				}
				working = [...leadingSystem, summaryUserMessage, ...tailMessages]
			}
		}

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
		const fixPrompt = options.reviewInstruction
			? `剧本（.nvs）校验未通过。只在上一份返修候选稿上修正下列校验错误，保留候选稿中已经改对的内容，不要回退到返修前的基准稿。直接输出修正后的完整 .nvs 正文。\n\n${options.reviewInstruction}\n\n校验错误：\n${errorLines.join('\n')}`
			: `剧本（.nvs）校验未通过，请根据以下错误直接输出修正后的完整 .nvs 脚本内容：\n${errorLines.join('\n')}`
		await options.onSteerFix(fixPrompt, signal)
		return { action: 'continue' }
	}
}
