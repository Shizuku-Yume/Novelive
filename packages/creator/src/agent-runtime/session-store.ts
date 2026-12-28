import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
	ImageContent,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from '@earendil-works/pi-ai'
import type { SessionCitation } from '../contract/drafts'
import { type ActiveModelRequest, ExecutionStore } from '../domain/execution'
import {
	type CrewRole,
	type DomainProject,
	type MessageFocus,
	readAttachment,
	type SessionEntryRecord,
	saveAttachment,
} from '../domain/project'
import { deliveredPipelineResults, openPipelineReplies } from './context-reads'
import type { UiCard } from './presentation'
import { bindQueuedInput, hydrateSessionContext } from './session'

export const LARGE_TEXT_REF_THRESHOLD = 8192

const TEXT_REF_PREVIEW_CHARS = 200
const PI_MESSAGE_FORMAT = 'pi-message-v1'
const UI_CARD_FORMAT = 'ui-card-v1'
const COMPACTION_FORMAT = 'compaction-v1'

interface ExternalTextRef {
	type: 'text_ref'
	attachmentPath: string
	charLength: number
	preview: string
	textSignature?: string
}

interface ExternalAttachmentRef {
	type: 'attachment_ref'
	attachmentPath: string
	mimeType: string
}

interface ExternalAssetRef {
	type: 'asset_ref'
	filePath: string
	mimeType: string
}

export interface PersistMessageOptions {
	modelInputIds?: readonly string[]
	effectiveAt?: SessionEntryRecord['effectiveAt']
	executionId?: string
	taskId?: string
	citations?: SessionCitation[]
	request?: ActiveModelRequest
	actor?: string
	focus?: MessageFocus | null
	largeTextThreshold?: number
	now?: number
	/** 创作者可读的中文摘要（调度器派发指令的展示文本，与发给模型的原文分开）。 */
	displaySummary?: string
	/** 该条助手消息的推理用时（毫秒）；模型原始推理文本不下发。 */
	thinkingDurationMs?: number
}

export interface RecoveredSessionInfo {
	sessionId: string
	role: CrewRole
	synthesizedToolCallIds: string[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTextRef(value: unknown): value is ExternalTextRef {
	return (
		isPlainRecord(value) &&
		value.type === 'text_ref' &&
		typeof value.attachmentPath === 'string' &&
		typeof value.charLength === 'number' &&
		typeof value.preview === 'string'
	)
}

function isAttachmentRef(value: unknown): value is ExternalAttachmentRef {
	return (
		isPlainRecord(value) &&
		value.type === 'attachment_ref' &&
		typeof value.attachmentPath === 'string' &&
		typeof value.mimeType === 'string'
	)
}

function isAssetRef(value: unknown): value is ExternalAssetRef {
	return (
		isPlainRecord(value) &&
		value.type === 'asset_ref' &&
		typeof value.filePath === 'string' &&
		typeof value.mimeType === 'string'
	)
}

function isTextBlock(value: unknown): value is TextContent {
	return (
		isPlainRecord(value) &&
		value.type === 'text' &&
		typeof value.text === 'string'
	)
}

function isImageBlock(value: unknown): value is ImageContent {
	return (
		isPlainRecord(value) &&
		value.type === 'image' &&
		typeof value.data === 'string' &&
		typeof value.mimeType === 'string'
	)
}

async function externalizeTextString(
	project: DomainProject,
	text: string,
	textSignature?: string,
	signal?: AbortSignal,
): Promise<ExternalTextRef> {
	const saved = await saveAttachment(project, {
		data: Buffer.from(text, 'utf8'),
		filename: 'text-ref.txt',
		mimeType: 'text/plain',
		signal,
	})
	return {
		type: 'text_ref',
		attachmentPath: saved.relativePath,
		charLength: text.length,
		preview: text.slice(0, TEXT_REF_PREVIEW_CHARS),
		...(textSignature !== undefined ? { textSignature } : {}),
	}
}

async function externalizeBlock(
	project: DomainProject,
	block: unknown,
	threshold: number,
	signal?: AbortSignal,
): Promise<unknown> {
	signal?.throwIfAborted()
	if (isTextBlock(block)) {
		if (block.text.length > threshold && block.text.length > 0) {
			return externalizeTextString(
				project,
				block.text,
				block.textSignature,
				signal,
			)
		}
		return { ...block }
	}
	if (isImageBlock(block)) {
		const bytes = Buffer.from(block.data, 'base64')
		if (bytes.byteLength === 0) {
			return { ...block }
		}
		const saved = await saveAttachment(project, {
			data: bytes,
			mimeType: block.mimeType,
			signal,
		})
		const ref: ExternalAttachmentRef = {
			type: 'attachment_ref',
			attachmentPath: saved.relativePath,
			mimeType: block.mimeType,
		}
		return ref
	}
	if (isPlainRecord(block)) {
		return { ...block }
	}
	return block
}

async function externalizeAgentMessage(
	project: DomainProject,
	message: AgentMessage,
	threshold: number,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const cloned: Record<string, unknown> = {
		...(message as unknown as Record<string, unknown>),
	}
	const content = cloned.content
	if (typeof content === 'string') {
		if (content.length > threshold && content.length > 0) {
			cloned.content = await externalizeTextString(
				project,
				content,
				undefined,
				signal,
			)
		}
		return cloned
	}
	if (Array.isArray(content)) {
		cloned.content = await Promise.all(
			content.map((block) =>
				externalizeBlock(project, block, threshold, signal),
			),
		)
	}
	return cloned
}

async function hydrateBlock(
	project: DomainProject,
	block: unknown,
): Promise<unknown> {
	if (isTextRef(block)) {
		const data = await readAttachment(project, block.attachmentPath)
		const textBlock: TextContent = {
			type: 'text',
			text: data.toString('utf8'),
			...(block.textSignature !== undefined
				? { textSignature: block.textSignature }
				: {}),
		}
		return textBlock
	}
	if (isAttachmentRef(block))
		return hydrateImage(
			readAttachment(project, block.attachmentPath),
			block.mimeType,
		)
	if (isAssetRef(block))
		return hydrateImage(project.readFile(block.filePath), block.mimeType)
	return block
}

/** 历史里的图丢了或成了空文件：留一句说明，不让整段对话再也发不出去。 */
async function hydrateImage(
	file: Promise<Buffer>,
	mimeType: string,
): Promise<ImageContent | TextContent> {
	const data = await file.catch(() => undefined)
	return data?.length
		? { type: 'image', data: data.toString('base64'), mimeType }
		: { type: 'text', text: '（这里原有一张图，文件已丢失。）' }
}

async function hydrateAgentMessage(
	project: DomainProject,
	rawMessage: Record<string, unknown>,
): Promise<AgentMessage> {
	const hydrated: Record<string, unknown> = { ...rawMessage }
	const content = hydrated.content
	if (isTextRef(content)) {
		const data = await readAttachment(project, content.attachmentPath)
		hydrated.content = data.toString('utf8')
		return hydrated as unknown as AgentMessage
	}
	if (Array.isArray(content)) {
		hydrated.content = await Promise.all(
			content.map((block) => hydrateBlock(project, block)),
		)
	}
	return hydrated as unknown as AgentMessage
}

function defaultActorForMessage(message: AgentMessage): string {
	switch (message.role) {
		case 'user':
			return 'user'
		case 'assistant':
			return 'assistant'
		case 'toolResult':
			return 'tool'
		case 'system':
			return 'system'
		default:
			return 'system'
	}
}

// 消息在模型里的顺序与会话时间线不同，尤其是工具执行期间的插话。
export const storedMessageSeq = new WeakMap<AgentMessage, number>()

// Pi uses the user role for source material and summaries too. Keep their
// provenance local rather than inferring authorship from model-visible text.
export const pipelineInputs = new WeakMap<AgentMessage, string>()
export const historySummaries = new WeakMap<AgentMessage, string>()

function rememberEntry(message: AgentMessage, entry: SessionEntryRecord) {
	storedMessageSeq.set(message, entry.seq)
	if (
		message.role === 'user' &&
		entry.origin === 'pipeline' &&
		entry.effectiveAt !== 'next_turn' &&
		entry.effectiveAt !== 'after_turn'
	) {
		const label = entry.content.displaySummary
		pipelineInputs.set(
			message,
			typeof label === 'string' ? label : '流程派发的任务与参考材料',
		)
	}
}

export function historySummary(
	summary: string,
	timestamp: number,
): UserMessage {
	const message: UserMessage = {
		role: 'user',
		content: [{ type: 'text', text: `[早期对话摘要]\n${summary}` }],
		timestamp,
	}
	historySummaries.set(message, summary)
	return message
}

export async function persistAgentMessage(
	project: DomainProject,
	sessionId: string,
	message: AgentMessage,
	options?: PersistMessageOptions,
	signal?: AbortSignal,
): Promise<SessionEntryRecord> {
	signal?.throwIfAborted()
	const threshold = options?.largeTextThreshold ?? LARGE_TEXT_REF_THRESHOLD
	const externalizedMessage = await externalizeAgentMessage(
		project,
		message,
		threshold,
		signal,
	)
	signal?.throwIfAborted()
	return project.store.runInTransaction(() => {
		const entry = project.store.appendSessionEntry({
			sessionId,
			kind: message.role === 'toolResult' ? 'tool' : 'message',
			actor: options?.actor ?? defaultActorForMessage(message),
			executionId: options?.executionId,
			taskId: options?.taskId,
			focus: options?.focus ?? null,
			effectiveAt: options?.effectiveAt,
			content: {
				format: PI_MESSAGE_FORMAT,
				message: externalizedMessage,
				...(options?.modelInputIds?.length
					? { modelInputIds: options.modelInputIds }
					: {}),
				...(options?.citations?.length
					? { context: { citations: options.citations } }
					: {}),
				...(options?.displaySummary !== undefined
					? { displaySummary: options.displaySummary }
					: {}),
				...(options?.thinkingDurationMs !== undefined
					? { thinkingDurationMs: options.thinkingDurationMs }
					: {}),
			},
			...(options?.now !== undefined ? { now: options.now } : {}),
		})
		options?.request?.deliver(entry.entryId)
		rememberEntry(message, entry)
		if (
			message.role === 'assistant' &&
			message.stopReason === 'stop' &&
			entry.origin === 'pipeline' &&
			entry.executionId
		)
			openPipelineReplies.add(message)
		return entry
	})
}

export function persistUiCard(
	project: DomainProject,
	sessionId: string,
	card: UiCard,
	options?: {
		actor?: string
		sourceSessionId?: string
		focus?: MessageFocus | null
		now?: number
	},
): SessionEntryRecord {
	return project.store.appendSessionEntry({
		sessionId,
		kind: 'card',
		sourceSessionId: options?.sourceSessionId,
		actor: options?.actor ?? 'system',
		focus: options?.focus ?? null,
		content: {
			format: UI_CARD_FORMAT,
			card,
		},
		...(options?.now !== undefined ? { now: options.now } : {}),
	})
}

export function persistCompactionEntry(
	project: DomainProject,
	sessionId: string,
	input: {
		summary: string
		compactedUpToSeq: number
		retainedSeqs?: number[]
		droppedCount: number
		actor?: string
		now?: number
	},
): SessionEntryRecord {
	return project.store.appendSessionEntry({
		sessionId,
		kind: 'compaction',
		actor: input.actor ?? 'system',
		content: {
			format: COMPACTION_FORMAT,
			summary: input.summary,
			compactedUpToSeq: input.compactedUpToSeq,
			...(input.retainedSeqs?.length
				? { retainedSeqs: input.retainedSeqs }
				: {}),
			droppedCount: input.droppedCount,
		},
		...(input.now !== undefined ? { now: input.now } : {}),
	})
}

export async function loadSessionMessages(
	project: DomainProject,
	source: string | readonly SessionEntryRecord[],
): Promise<AgentMessage[]> {
	const entries =
		typeof source === 'string'
			? project.store.listSessionEntries(source)
			: source

	let latestCompaction: {
		seq: number
		summary: string
		compactedUpToSeq: number
		retainedSeqs?: Set<number>
		createdAt: number
	} | null = null

	for (const entry of entries) {
		if (entry.kind !== 'compaction') continue
		const { summary, compactedUpToSeq } = entry.content
		if (
			typeof summary === 'string' &&
			typeof compactedUpToSeq === 'number' &&
			(latestCompaction === null || entry.seq > latestCompaction.seq)
		) {
			latestCompaction = {
				seq: entry.seq,
				summary,
				compactedUpToSeq,
				retainedSeqs: Array.isArray(entry.content.retainedSeqs)
					? new Set(entry.content.retainedSeqs)
					: undefined,
				createdAt: entry.createdAt,
			}
		}
	}

	const messages: AgentMessage[] = []
	if (latestCompaction) {
		messages.push(
			historySummary(latestCompaction.summary, latestCompaction.createdAt),
		)
	}

	let delivered: Set<string> | undefined
	const minSeq = latestCompaction ? latestCompaction.compactedUpToSeq : 0
	for (const entry of entries) {
		if (entry.seq <= minSeq && !latestCompaction?.retainedSeqs?.has(entry.seq))
			continue
		if (entry.kind !== 'message' && entry.kind !== 'tool') continue
		const rawMessage = entry.content.message
		if (!isPlainRecord(rawMessage)) continue
		if (rawMessage.role === 'assistant' && rawMessage.stopReason === 'error')
			continue
		const message = hydrateSessionContext(
			await hydrateAgentMessage(project, rawMessage),
			entry,
		)
		rememberEntry(message, entry)
		if (
			(message.role === 'toolResult' ||
				(message.role === 'assistant' && message.stopReason === 'stop')) &&
			entry.origin === 'pipeline' &&
			entry.executionId
		) {
			delivered ??= new Set(
				project.database
					.prepare(
						`WITH RECURSIVE done(execution_id) AS (
							SELECT execution_id FROM task_execution WHERE session_id=? AND status='delivered'
							UNION SELECT e.resumes_execution_id FROM task_execution e JOIN done USING(execution_id)
							WHERE e.resumes_execution_id IS NOT NULL
						) SELECT execution_id FROM done`,
					)
					.all(entry.sessionId)
					.map((row) => String(row.execution_id)),
			)
			if (delivered.has(entry.executionId)) {
				if (message.role === 'toolResult') deliveredPipelineResults.add(message)
			} else if (message.role === 'assistant') openPipelineReplies.add(message)
		}
		messages.push(
			entry.actor === 'user' &&
				(entry.effectiveAt === 'next_turn' ||
					entry.effectiveAt === 'after_turn')
				? bindQueuedInput(message, entry.entryId)
				: message,
		)
	}

	return messages
}

export function loadSessionTimeline(
	project: DomainProject,
	sessionId: string,
): SessionEntryRecord[] {
	return project.store.listSessionEntries(sessionId)
}

function findDanglingToolCalls(
	messages: readonly AgentMessage[],
): Array<{ id: string; name: string }> {
	const pending = new Map<string, { id: string; name: string }>()
	for (const message of messages) {
		if (message.role === 'assistant' && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block.type === 'toolCall') {
					pending.set(block.id, { id: block.id, name: block.name })
				}
			}
		} else if (message.role === 'toolResult') {
			pending.delete(message.toolCallId)
		}
	}
	return Array.from(pending.values())
}

// Tool call IDs may repeat across replies. A candidate for the same asset from
// an earlier turn is not evidence that this particular call finished.
function interruptedPaint(
	project: DomainProject,
	sessionId: string,
	assistantEntryId: string,
	toolCallId: string,
):
	| { text: string; isError: boolean; details: ToolResultMessage['details'] }
	| undefined {
	const row = project.database
		.prepare(`SELECT r.state, r.result_ref, r.target_id, c.state AS candidate
		FROM task_execution e JOIN model_request r USING(execution_id)
		LEFT JOIN asset_candidate c ON c.work_id=e.work_id AND c.asset_id=r.target_id AND c.candidate_id=r.result_ref
		WHERE e.session_id=? AND json_extract(e.input_ref,'$.assistantEntryId')=?
		AND json_extract(e.input_ref,'$.toolCallId')=? AND json_extract(e.input_ref,'$.assetId')=r.target_id
		ORDER BY r.rowid DESC LIMIT 1`)
		.get(sessionId, assistantEntryId, toolCallId)
	if (!row) return
	const assetId = String(row.target_id)
	if (row.candidate) {
		const checkPassed = row.candidate !== 'rejected'
		return {
			text: `已保存 ${assetId} 的候选图 ${row.result_ref}（${row.candidate === 'adopted' ? '已采用' : checkPassed ? '待选择' : '已退回'}）。不要重复生成。`,
			isError: !checkPassed,
			details: { assetId, versionId: String(row.result_ref), checkPassed },
		}
	}
	if (row.result_ref === 'local-image-delivery')
		return {
			text: `${assetId} 已有图片或下载地址，只需继续处理，不要重新生成。`,
			isError: true,
			details: { assetId, localDeliveryPending: true },
		}
	if (row.state === 'rejected' || row.result_ref === 'refused')
		return {
			text: `${assetId} 的绘制请求已被拒绝，没有交付候选。`,
			isError: true,
			details: { assetId },
		}
	if (row.state === 'delivered')
		return {
			text: `${assetId} 已返回，但没有可用的候选。请先核对成品再决定是否重画。`,
			isError: true,
			details: { assetId, checkPassed: false },
		}
	return {
		text: `${assetId} 已发出，无法确认是否已生成。请等创作者确认，不要重复请求。`,
		isError: true,
		details: { assetId, requestUncertain: true },
	}
}

export async function recoverInterruptedSession(
	project: DomainProject,
	sessionId: string,
	now?: number,
	signal?: AbortSignal,
): Promise<RecoveredSessionInfo | null> {
	signal?.throwIfAborted()
	const session = project.store.getSession(sessionId)
	if (!session) return null

	const timestamp = now ?? Date.now()
	const wasRunning = session.status === 'running'
	if (wasRunning) {
		project.store.runInTransaction(() => {
			new ExecutionStore(project).interruptSession(sessionId, 'process_exit')
			project.store.updateSessionStatus(sessionId, 'interrupted', {
				now: timestamp,
			})
		})
	}

	const messages = await loadSessionMessages(project, sessionId)
	const dangling = findDanglingToolCalls(messages)
	const synthesizedToolCallIds: string[] = []

	for (const tc of dangling) {
		const original = project.database
			.prepare(`SELECT e.entry_id,e.execution_id,e.task_id FROM session_entry e
			JOIN json_each(e.content_json,'$.message.content') p
			WHERE e.session_id=? AND e.actor='assistant' AND p.type='object'
			AND json_extract(p.value,'$.type')='toolCall' AND json_extract(p.value,'$.id')=?
			ORDER BY e.seq DESC LIMIT 1`)
			.get(sessionId, tc.id)
		// 有些写工具逐项提交。调用编号会跨轮重复，只恢复原助手消息已落盘的部分。
		const saved = session.progress?.partialTool
		const partial =
			isPlainRecord(saved) &&
			saved.entryId === original?.entry_id &&
			saved.toolCallId === tc.id &&
			typeof saved.text === 'string'
				? saved
				: undefined
		const paint =
			tc.name === 'art_paint' && typeof original?.entry_id === 'string'
				? interruptedPaint(project, sessionId, original.entry_id, tc.id)
				: undefined
		const syntheticResult: ToolResultMessage = {
			role: 'toolResult',
			toolCallId: tc.id,
			toolName: tc.name,
			content: [
				{
					type: 'text',
					text:
						paint?.text ??
						(partial
							? String(partial.text)
							: '该工具调用因应用意外中断而未完成，请先核对当前状态，再决定重试或继续。'),
				},
			],
			isError: paint?.isError ?? (!partial || partial.isError === true),
			details:
				paint?.details ?? (partial?.details as ToolResultMessage['details']),
			timestamp,
		}
		await persistAgentMessage(
			project,
			sessionId,
			syntheticResult,
			{
				actor: 'system',
				executionId:
					typeof original?.execution_id === 'string'
						? original.execution_id
						: undefined,
				taskId:
					typeof original?.task_id === 'string' ? original.task_id : undefined,
				now: timestamp,
			},
			signal,
		)
		synthesizedToolCallIds.push(tc.id)
	}

	if (wasRunning || synthesizedToolCallIds.length > 0) {
		signal?.throwIfAborted()
		const summary =
			synthesizedToolCallIds.length > 0
				? `会话意外中断，已根据执行记录补齐 ${synthesizedToolCallIds.length} 条工具回执。`
				: '会话在执行过程中意外中断，请核对当前状态后继续执行。'
		const recoveryCard: UiCard = {
			kind: 'sync_notice',
			status: 'warning',
			title: wasRunning ? '会话已从意外中断中恢复' : '会话已从中断中恢复',
			summary,
			actions: [
				{
					id: 'resume',
					label: '继续执行',
					kind: 'primary',
					actionType: 'retry',
				},
			],
		}
		persistUiCard(project, sessionId, recoveryCard, {
			actor: 'system',
			now: timestamp,
		})
	}

	return {
		sessionId,
		role: session.role,
		synthesizedToolCallIds,
	}
}

export async function recoverInterruptedSessions(
	project: DomainProject,
	workId: string,
	now?: number,
): Promise<RecoveredSessionInfo[]> {
	const running = project.store.sessions.listSessions(workId, {
		status: 'running',
		includeChildren: true,
	})
	const recovered: RecoveredSessionInfo[] = []
	for (const session of running) {
		const info = await recoverInterruptedSession(
			project,
			session.sessionId,
			now,
		)
		if (info) {
			recovered.push(info)
		}
	}
	return recovered
}

export function canReuseSessionStep(
	project: DomainProject,
	sessionId: string,
	inputHash: string,
): boolean {
	return project.store.canReuseSessionStep(sessionId, inputHash)
}
