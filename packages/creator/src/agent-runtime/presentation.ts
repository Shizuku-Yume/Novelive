import type {
	AgentTool,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolExecutionMode,
} from '@earendil-works/pi-agent-core'
import type { Message, ToolResultMessage } from '@earendil-works/pi-ai'
import type { Schema, Static } from '@earendil-works/pi-schema'
import type { CardChange, UiCardFieldDto } from '../contract/refs'
import type { SourceCitation } from '../contract/source'
import type { RunChildren } from './children-types'
import {
	AgentRuntimeError,
	classifyRuntimeError,
	type RuntimeErrorAction,
	type StructuredRuntimeError,
} from './errors'

export type UiCardStatus =
	| 'running'
	| 'success'
	| 'warning'
	| 'error'
	| 'pending_confirm'
	| 'approved'
	| 'rejected'

export type UiCardKind =
	| 'tool_progress'
	| 'tool_result'
	| 'member_card'
	| 'proposal'
	| 'review'
	| 'asset_preview'
	| 'sync_notice'
	| 'error'
	| 'compaction'

export interface UiCardField {
	jump?: UiCardFieldDto['jump']
	citation?: SourceCitation
	label: string
	value: string
}

export interface UiCardAction {
	id: string
	label: string
	kind: 'primary' | 'secondary' | 'danger'
	actionType:
		| 'approve_proposal'
		| 'reject_proposal'
		| 'retry'
		| 'switch_model'
		| 'open_settings'
		| 'navigate_session'
		| 'desensitize_confirm'
	payload?: Record<string, string>
}

export interface UiCard {
	change?: CardChange
	cardId?: string
	kind: UiCardKind
	status: UiCardStatus
	title: string
	summary: string
	fields?: UiCardField[]
	badges?: string[]
	assetIds?: string[]
	candidateIds?: string[]
	actions?: UiCardAction[]
	error?: StructuredRuntimeError
}

export interface CrewToolPresentationContext {
	toolName: string
	toolCallId: string
	status: 'running' | 'success' | 'error'
	durationMs?: number
}

export interface CrewTool<
	TParameters extends Schema<unknown> = Schema<unknown>,
	TDetails = unknown,
> {
	readonly name: string
	readonly label: string
	readonly description: string
	readonly parameters: TParameters
	readonly executionMode?: ToolExecutionMode
	readonly replay?: 'never' | 'safe'
	/** Resolve the actual target before saving the call. Pi still validates the arguments. */
	prepareArguments?(args: unknown): unknown
	/** 本次请求实际采用的能力和进入上下文的本工具成功结果；不是模型自报。 */
	onModelInput?(
		vision: boolean,
		results: readonly Pick<ToolResultMessage, 'toolCallId' | 'content'>[],
	): void
	execute(
		toolCallId: string,
		params: Static<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
		runChildren?: RunChildren<CrewTool>,
	): Promise<AgentToolResult<TDetails>>
	present(
		args: Static<TParameters>,
		result: AgentToolResult<TDetails> | undefined,
		context: CrewToolPresentationContext,
	): UiCard
}
/** 已通过 defineCrewTool 注册的工具名 → 中文展示名。 */
const registeredCrewToolLabels = new Map<string, string>()

/**
 * 已注册 crew 工具的中文展示名查询。内部文案（如卡死中止错误）需要引用
 * 工具时只允许透出该展示名，绝不带原始工具名；未注册时返回 undefined，
 * 调用方应退回通用中文表述。
 */
export function crewToolDisplayLabel(toolName: string): string | undefined {
	return registeredCrewToolLabels.get(toolName)
}

export function defineCrewTool<
	TParameters extends Schema<unknown>,
	TDetails = unknown,
>(tool: CrewTool<TParameters, TDetails>): CrewTool<TParameters, TDetails> {
	registeredCrewToolLabels.set(tool.name, tool.label)
	return tool
}

export function toPiAgentTool<
	TParameters extends Schema<unknown>,
	TDetails = unknown,
>(
	tool: CrewTool<TParameters, TDetails>,
	runChildren?: RunChildren<CrewTool>,
): AgentTool<TParameters, TDetails> {
	return {
		name: tool.name,
		label: tool.label,
		description: tool.description,
		parameters: tool.parameters,
		executionMode: tool.executionMode,
		replay: tool.replay,
		async execute(toolCallId, params, signal, onUpdate) {
			signal?.throwIfAborted()
			const result = await tool.execute(
				toolCallId,
				params as unknown as Static<TParameters>,
				signal,
				onUpdate,
				runChildren,
			)
			signal?.throwIfAborted()
			return result
		},
	}
}

const SANITIZED_PLACEHOLDER = '操作已完成，详情已整理。'

function looksLikeRawJson(text: string): boolean {
	const first = text[0]
	const last = text[text.length - 1]
	if (!((first === '{' && last === '}') || (first === '[' && last === ']'))) {
		return false
	}
	try {
		JSON.parse(text)
		return true
	} catch {
		return false
	}
}

const STACK_FRAME_RE = /^\s+at\s+\S+/m
const ERROR_HEADER_RE = /^(?:\w+)?(?:Error|Exception)\b/

function looksLikeStackTrace(text: string): boolean {
	if (!STACK_FRAME_RE.test(text)) {
		return false
	}
	const firstLine = text.split('\n', 1)[0] ?? ''
	return ERROR_HEADER_RE.test(firstLine) || text.includes('\n')
}

const CJK_CHAR_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿]/u

export function sanitizeCardText(text: string): string {
	const trimmed = text.trim()
	if (trimmed.length === 0) {
		return trimmed
	}
	if (looksLikeRawJson(trimmed) || looksLikeStackTrace(trimmed)) {
		return SANITIZED_PLACEHOLDER
	}
	return trimmed
}

/** `.nvs` 剧本场景头：`scene <标题>` 行（可隔空行）紧跟 `source <段范围>` 行。 */
const SCRIPT_SCENE_HEAD_RE = /^\s*scene\s+\S[^\n]*\n(?:\s*\n)*\s*source\s+\S/m

/**
 * 会话正文是否是原始剧本（.nvs）片段：编剧模式 A 的流式产出以
 * `scene <标题>` + `source <范围>` 开场，这类文本只面向模型与校验管线，
 * 绝不下发到界面——DTO 层据此换成创作者可读摘要。
 */
export function looksLikeScriptText(text: string): boolean {
	const trimmed = text.trimStart().replace(/^`{3}[a-zA-Z]*\s*\n?/, '')
	return SCRIPT_SCENE_HEAD_RE.test(trimmed)
}

/**
 * 错误 → 用户可见单行文案：只允许封装过的中文信息透出，
 * 原始英文 message、错误码、堆栈、JSON 一律回退到给定的中文兜底文案。
 */
export function sanitizeUserFacingError(
	error: unknown,
	fallback: string,
): string {
	const message =
		error instanceof AgentRuntimeError
			? error.structured.message
			: error instanceof Error
				? error.message
				: typeof error === 'string'
					? error
					: undefined
	if (!message) {
		return fallback
	}
	const trimmed = message.trim()
	if (
		trimmed.length === 0 ||
		!CJK_CHAR_RE.test(trimmed) ||
		/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+|E_[A-Z0-9_]+|W_[A-Z0-9_]+|SQLITE_\w+|TypeError|ReferenceError|SyntaxError|RangeError)\b/.test(
			trimmed,
		) ||
		STACK_FRAME_RE.test(trimmed) ||
		trimmed === SANITIZED_PLACEHOLDER ||
		/[{}[\]\r\n]|:\/\/|\b(?:bearer|authorization|sk[-_]|api[-_ ]?key\s*[:=]|(?:key|secret|password|token)\s*[:=])|(?:密钥|令牌)\s*[:：=]/i.test(
			trimmed,
		)
	) {
		return fallback
	}
	return sanitizeCardText(trimmed)
}

const ERROR_ACTION_PRESENTATION: Record<
	Exclude<RuntimeErrorAction, 'none'>,
	{ label: string; kind: UiCardAction['kind'] }
> = {
	retry: { label: '重试', kind: 'primary' },
	switch_model: { label: '更换模型', kind: 'secondary' },
	open_settings: { label: '前往设置', kind: 'secondary' },
	desensitize_confirm: { label: '换画法重画', kind: 'primary' },
}

function toErrorCardActions(actions: RuntimeErrorAction[]): UiCardAction[] {
	const result: UiCardAction[] = []
	for (const action of actions) {
		if (action === 'none') {
			continue
		}
		const presentation = ERROR_ACTION_PRESENTATION[action]
		result.push({
			id: `error_${action}`,
			label: presentation.label,
			kind: presentation.kind,
			actionType: action,
		})
	}
	return result
}

export function presentRuntimeErrorCard(
	error: unknown,
	title?: string,
): UiCard {
	const { details: _internal, ...structured } = classifyRuntimeError(error)
	if (structured.statusCode)
		structured.message = `HTTP ${structured.statusCode}：${structured.message}`
	const actions = toErrorCardActions(structured.actions)
	return {
		kind: 'error',
		status: 'error',
		title: title ?? structured.title,
		summary: structured.message,
		fields:
			structured.suggestion.length > 0
				? [{ label: '建议', value: structured.suggestion }]
				: undefined,
		actions: actions.length > 0 ? actions : undefined,
		error: structured,
	}
}

export function toolFailure(
	operation: string,
	card: UiCard,
	args: unknown,
	result: AgentToolResult<unknown> | undefined,
): StructuredRuntimeError {
	const details = result?.details
	const uncertain =
		!!details &&
		typeof details === 'object' &&
		'requestUncertain' in details &&
		details.requestUncertain === true
	const entry =
		args && typeof args === 'object' && 'entry' in args ? args.entry : undefined
	const target = sanitizeUserFacingError(
		card.fields?.find(
			(field) => field.label === '资产' || field.label === '目标',
		)?.value ??
			(entry && typeof entry === 'object' && 'name' in entry
				? entry.name
				: undefined),
		'',
	)
	// 业务工具返回的正文含模型专用字段路径与参数示例。只保留展示卡的中文原因。
	// Pi 捕获的异常没有工具的 isError 标记，按已知服务错误分类，不回显原文。
	if (!result?.isError && result?.content[0]?.type === 'text') {
		const failure = classifyRuntimeError(result.content[0].text)
		if (failure.code !== 'unknown')
			return { ...failure, operation, target: target || undefined }
	}
	return {
		code: 'tool_error',
		operation,
		...(target ? { target } : {}),
		title: sanitizeUserFacingError(card.title, `${operation}失败`),
		message: sanitizeUserFacingError(
			card.summary,
			`${operation}未完成，请核对目标和输入。`,
		),
		suggestion: uncertain
			? '请先核对结果。重新生成图片可能重复计费。'
			: card.summary.includes('请')
				? ''
				: '请核对操作目标和输入内容后再处理。',
		actions: card.actions?.some((a) => a.actionType === 'desensitize_confirm')
			? ['desensitize_confirm']
			: [],
		retryable: false,
	}
}

export function presentCrewToolCall<
	TParameters extends Schema<unknown>,
	TDetails,
>(
	tool: CrewTool<TParameters, TDetails>,
	args: unknown,
	result: AgentToolResult<TDetails> | undefined,
	context: CrewToolPresentationContext,
): UiCard {
	let card: UiCard
	try {
		card = tool.present(args as Static<TParameters>, result, context)
	} catch (err) {
		return presentRuntimeErrorCard(err, `${tool.label}展示异常`)
	}
	const isError = context.status === 'error' || result?.isError === true
	const sanitized: UiCard = {
		...card,
		title: sanitizeCardText(card.title),
		summary: sanitizeCardText(card.summary),
		fields: card.fields?.map((field) => ({
			...(card.kind === 'member_card' && field.jump
				? { jump: field.jump }
				: {}),
			label: field.label,
			value: sanitizeCardText(field.value),
		})),
	}
	if (isError) {
		sanitized.status = 'error'
		const error =
			sanitized.error ?? toolFailure(tool.label, sanitized, args, result)
		sanitized.error = error
		sanitized.title = error.title
		sanitized.summary = error.message
		sanitized.fields = sanitized.fields?.filter((field) =>
			sanitizeUserFacingError(field.value, ''),
		)
		if (!sanitized.actions && error.actions.length)
			sanitized.actions = toErrorCardActions(error.actions)
	}
	return sanitized
}

/** 每次请求前告诉工具：模型能不能看图、它的哪些结果还在上下文里。 */
export function reportModelInput(
	tools: Iterable<Pick<CrewTool, 'name' | 'onModelInput'>>,
	vision: boolean,
	messages: readonly Message[],
) {
	const results = messages.filter((m) => m.role === 'toolResult')
	for (const tool of tools)
		tool.onModelInput?.(
			vision,
			results.filter((m) => m.toolName === tool.name && !m.isError),
		)
}
