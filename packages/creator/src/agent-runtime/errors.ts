import { getOverflowPatterns, type Usage } from '@earendil-works/pi-ai'
import type { StructuredRuntimeErrorDto } from '../contract/refs'
import { providerDiagnostics } from '../infra/provider-diagnostics'
import { providerMessage, providerWords } from '../infra/provider-words'
import { NO_CHANNEL } from '../models'

export type RuntimeErrorCode = StructuredRuntimeErrorDto['code']
export type RuntimeErrorAction = StructuredRuntimeErrorDto['actions'][number]

export interface StructuredRuntimeError extends StructuredRuntimeErrorDto {
	details?: Record<string, string | number | boolean>
}

export class AgentRuntimeError extends Error {
	readonly code: RuntimeErrorCode
	readonly structured: StructuredRuntimeError

	constructor(structured: StructuredRuntimeError, cause?: unknown) {
		super(structured.message, cause !== undefined ? { cause } : undefined)
		this.name = 'AgentRuntimeError'
		this.code = structured.code
		this.structured = structured
	}
}

export type ImageFailureInfo = Pick<
	StructuredRuntimeErrorDto,
	'statusCode' | 'diagnostic'
>

/** 工具结果也会写入会话。只在这里挑出服务实际返回的字段，不复制整个 details。 */
export function imageFailureInfo({
	details,
	statusCode,
}: Pick<StructuredRuntimeError, 'details' | 'statusCode'>):
	| ImageFailureInfo
	| undefined {
	const diagnostic =
		details &&
		providerDiagnostics({
			providerCode: details.providerCode,
			providerType: details.providerType,
			providerMessage: details.providerMessage,
		})
	const hasReply =
		diagnostic &&
		(diagnostic.providerCode ||
			diagnostic.providerType ||
			diagnostic.providerMessage)
	if (!hasReply && !statusCode) return
	return {
		...(statusCode ? { statusCode } : {}),
		...(hasReply ? { diagnostic } : {}),
	}
}

const CONTENT_POLICY_PATTERNS: readonly RegExp[] = [
	/content[_ -]?filter/i,
	/content[_ -]?policy/i,
	/moderation/i,
	/safety[_ -]?(?:filter|policy|block|system|violation|check)/i,
	/data_inspection_failed/i,
	/inappropriate content/i,
	/unsafe content/i,
	/harmful content/i,
	/prohibited content/i,
	/output blocked/i,
	/input blocked/i,
	/blocked by (?:the )?(?:safety|policy|content)/i,
	/violates? (?:our )?(?:usage|content|safety) polic(?:y|ies)/i,
	/against (?:my|our) (?:safety|content|usage) (?:policy|guidelines)/i,
	/i (?:cannot|can't|am unable to) (?:fulfill|assist|help|generate|comply|provide).*(?:safety|policy|guidelines|harmful|inappropriate)/i,
	/(?:^|[\s,.:;([{"'])refusal(?:$|[\s,.:;)\]}"'])/i,
	/(?:^|[\s,.:;([{"'])sensitive(?:$|[\s,.:;)\]}"'])/i,
	/内容安全/,
	/安全策略/,
	/敏感内容/,
	/违规内容/,
	/内容审核/,
	/触发.*安全/,
	/不符合.*安全/,
	/抱歉.*(?:无法|不能).*(?:满足|回答|提供|生成|协助|处理|涉及)/,
]

const INSUFFICIENT_BALANCE_PATTERNS: readonly RegExp[] = [
	/insufficient[_ -]?(?:balance|quota|funds|credit|credits)/i,
	/exceeded your current quota/i,
	/out of credits/i,
	/payment required/i,
	/billing[_ -]?(?:hard_limit|limit|error|required)/i,
	/余额不足/,
	/额度不足/,
	/配额已用尽/,
	/欠费/,
]

const AUTH_ERROR_PATTERNS: readonly RegExp[] = [
	/unauthorized/i,
	/invalid[_ -]?api[_ -]?key/i,
	/incorrect api key/i,
	/authentication[_ -]?(?:failed|error|required)/i,
	/auth[_ -]?failed/i,
	/invalid[_ -]?token/i,
	/token expired/i,
	/access[_ -]?denied/i,
	/permission[_ -]?denied/i,
	/forbidden/i,
	/鉴权失败/,
	/认证失败/,
	/密钥无效/,
	/API\s*Key\s*无效/i,
]

const MODEL_MISSING_PATTERNS: readonly RegExp[] = [
	/model[_ -]?not[_ -]?found/i,
	/unknown model/i,
	/model\s+\S+\s+(?:is\s+)?not\s+found/i,
	/模型不存在/,
]

const MODEL_UNSUPPORTED_PATTERNS: readonly RegExp[] = [
	/invalid model/i,
	/does not support/i,
	/not supported/i,
	/unsupported[_ -](?:model|parameter|feature|capability|tool|image|thinking|reasoning)/i,
	/不支持该模型/,
	/不支持工具调用/,
]

// Never display a provider-supplied parameter name unless it is a known wire field.
const SAFE_PARAMETER =
	/(?:unsupported[_ -]parameter|parameter|["']?param["']?)\s*[:=]?\s*["'`]?\b(max_tokens|max_completion_tokens|max_output_tokens|temperature|top_p|top_k|reasoning_effort|reasoning|thinking|tool_choice|tools|parallel_tool_calls|response_format|stream_options|frequency_penalty|presence_penalty|seed|logprobs|stop)(?=$|[\s"'`,.;}])/i
const UNSUPPORTED_PARAMETER =
	/unsupported[_ -](?:parameter|value)|(?:parameter|param).{0,80}(?:not supported|does not support|unsupported)/i

const NETWORK_ERROR_CODES: Record<string, string> = {
	ECONNRESET: '连接被重置',
	ECONNREFUSED: '连接被拒绝',
	ENOTFOUND: '无法解析服务地址',
	EAI_AGAIN: '服务地址解析暂时失败',
	ECONNABORTED: '连接已中断',
	EPIPE: '连接已关闭',
	EHOSTUNREACH: '无法连接服务器',
	ENETUNREACH: '网络不可达',
	UND_ERR_SOCKET: '连接已断开',
	UND_ERR_CONNECT_TIMEOUT: '连接超时',
	ETIMEDOUT: '连接超时',
}

const RATE_LIMIT = /rate[_ -]?limit|too many requests|限流|请求过于频繁/i
const SERVICE_FAILURE =
	/service[_ -]?unavailable|bad gateway|gateway timeout|overload|服务不可用|服务过载/i

const TIMEOUT = /timed?[_ ]?out|timeout|etimedout|超时|超过请求时限/i
const INVALID_OUTPUT =
	/invalid[_ -]?(?:json|response|output)|(?:json|response|output|schema) (?:parse|validation|format) (?:error|failed)|unexpected (?:end of json|token|response)|malformed server-sent event|not valid json|validation failed for tool|(?:返回|响应|输出|结果).{0,8}(?:格式|解析|校验|不符合)|结构化(?:输出|结果)/i

const NETWORK_ERROR_PATTERNS: readonly RegExp[] = [
	/fetch failed/i,
	/network[_ -]?error/i,
	/connection (?:error|reset|refused|closed|terminated|dropped|interrupted)/i,
	/socket hang up/i,
	// 回复途中被对方掐断时，Node 只给这一个词。
	/\bterminated\b/i,
	/stream ended/i,
	/unexpected eof/i,
	/econnreset/i,
	/econnrefused/i,
	/enotfound/i,
	/网络/,
	/连接失败/,
]

const EXTRA_CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
	/context[_ -]?(?:length|window|limit)[_ -]?(?:exceeded|reached|overflow)/i,
	/max(?:imum)?[_ -]?(?:context|tokens)/i,
	/上下文超限/,
	/上下文长度/,
	/输入过长/,
]

const ABORT_PATTERNS: readonly RegExp[] = [
	/\baborted\b/i,
	/\bcancelled\b/i,
	/\bcanceled\b/i,
	/请求已取消/,
	/操作已取消/,
	/用户取消/,
]

const INVALID_STATE_PATTERNS: readonly RegExp[] = [
	/invalid[_ -]?state/i,
	/cannot continue/i,
	/no messages to continue/i,
	/状态无效/,
	/未配置模型/,
	/模型未配置/,
]

const STATUS_FROM_TEXT_RE =
	/(?:API error \((\d{3})\)|status(?:Code)?[:=\s]+(\d{3})|HTTP(?:\/[\d.]+)?[:\s]+(\d{3})|^(\d{3})(?:\s|:|$))/i

interface ExtractedErrorInfo {
	names: string[]
	codes: string[]
	statuses: number[]
	messages: string[]
	parameters: string[]
}

function readRecordString(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = record[key]
	return typeof value === 'string' && value.trim().length > 0
		? value.trim()
		: undefined
}

function readRecordNumber(
	record: Record<string, unknown>,
	key: string,
): number | undefined {
	const value = record[key]
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function parseStatusFromMessage(text: string): number | undefined {
	const match = STATUS_FROM_TEXT_RE.exec(text)
	if (!match) return undefined
	const raw = match[1] ?? match[2] ?? match[3] ?? match[4]
	if (!raw) return undefined
	const parsed = Number(raw)
	return Number.isInteger(parsed) && parsed >= 100 && parsed <= 599
		? parsed
		: undefined
}

function collectErrorInfo(
	error: unknown,
	info: ExtractedErrorInfo,
	seen: Set<unknown>,
	depth: number,
): void {
	if (error === null || error === undefined || depth > 4) return
	if (typeof error === 'string') {
		const trimmed = error.trim()
		if (trimmed.length > 0) {
			info.messages.push(trimmed)
			const status = parseStatusFromMessage(trimmed)
			if (status !== undefined) info.statuses.push(status)
		}
		return
	}
	if (typeof error !== 'object') {
		info.messages.push(String(error))
		return
	}
	if (seen.has(error)) return
	seen.add(error)

	if (error instanceof Error && error.name) info.names.push(error.name)
	const record = error as Record<string, unknown>
	for (const key of ['status', 'statusCode']) {
		const value = readRecordNumber(record, key)
		if (
			value !== undefined &&
			Number.isInteger(value) &&
			value >= 100 &&
			value <= 599
		)
			info.statuses.push(value)
	}
	for (const key of [
		'message',
		'code',
		'type',
		'reason',
		'rawStopReason',
		'errorMessage',
	]) {
		const value = readRecordString(record, key)
		if (!value) continue
		if (key === 'code' || key === 'type') info.codes.push(value)
		collectErrorInfo(value, info, seen, depth + 1)
	}

	const param = readRecordString(record, 'param')
	if (param) info.parameters.push(param)

	if ('cause' in record && record.cause !== undefined) {
		collectErrorInfo(record.cause, info, seen, depth + 1)
	}
	if ('error' in record && record.error !== undefined) {
		collectErrorInfo(record.error, info, seen, depth + 1)
	}
	if ('response' in record && record.response !== undefined) {
		collectErrorInfo(record.response, info, seen, depth + 1)
	}
}

export function isContentPolicyMessage(text: string): boolean {
	if (!text) return false
	return CONTENT_POLICY_PATTERNS.some((pattern) => pattern.test(text))
}

export function classifyLengthLimit(
	usage: Usage,
	contextWindow: number,
): StructuredRuntimeError {
	// 推理已计入输出；命中缓存的输入同样占用上下文。
	const tokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output
	if (tokens >= contextWindow) {
		return {
			code: 'context_overflow',
			title: '模型上下文已用尽',
			message: '输入和回复已占满模型的上下文，回复未完成。',
			suggestion: '请缩短输入，或换用上下文更大的模型后重试。',
			actions: ['switch_model', 'retry'],
			retryable: false,
		}
	}
	return {
		code: 'invalid_output',
		title: '模型输出被截断',
		message: '回复达到模型的输出上限，内容不完整。',
		suggestion: '请在模型设置中提高输出上限，或缩短单次生成的内容。',
		actions: ['open_settings', 'retry'],
		retryable: false,
	}
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	return Boolean(
		signal?.aborted ||
			(error instanceof AgentRuntimeError && error.code === 'aborted'),
	)
}

export function classifyRuntimeError(
	error: unknown,
	receivedText = false,
	/** 我们没有取消时填 false：供应商正文里的 canceled 是它自己断了。 */
	cancellable = true,
): StructuredRuntimeError {
	if (error instanceof AgentRuntimeError) {
		return error.structured
	}

	const info: ExtractedErrorInfo = {
		names: [],
		codes: [],
		statuses: [],
		messages: [],
		parameters: [],
	}
	collectErrorInfo(error, info, new Set(), 0)

	const combined = [...info.names, ...info.codes, ...info.messages].join(' ')
	const primaryStatus = info.statuses[0]
	const status =
		primaryStatus === undefined ? {} : { statusCode: primaryStatus }
	// 不把 SDK 合成的错误文本、code/type 或日志里碰巧出现的 400 当作原话。
	const badRequest =
		typeof error === 'object' &&
		error !== null &&
		'status' in error &&
		error.status === 400
	const words = badRequest
		? 'message' in error && typeof error.message === 'string'
			? providerMessage(error.message)
			: undefined
		: providerWords(info.messages)
	// 程序自己的读写或代码错误，原文对创作者没有用，只进日志。
	const internal =
		/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|SQLITE \w+|(?:Type|Reference|Syntax|Range)Error)\b/.test(
			words ?? '',
		)
	const said = internal
		? '是程序内部的错误，详情记在日志里。'
		: words
			? `原话：${words}`
			: '没有说明原因。'
	const refusal = (kind: 'model' | 'parameter' | 'request') =>
		badRequest
			? { refusal: kind, ...(!internal && words ? { words } : {}) }
			: undefined
	const networkCode = info.codes.find((code) =>
		Object.hasOwn(NETWORK_ERROR_CODES, code),
	)
	const timedOut =
		primaryStatus === 408 ||
		primaryStatus === 504 ||
		(!networkCode && TIMEOUT.test(combined))

	// 带状态码就是服务端答复，不是我们取消的。
	if (
		cancellable &&
		primaryStatus === undefined &&
		!networkCode &&
		!timedOut &&
		(info.names.includes('AbortError') ||
			info.codes.includes('ABORT_ERR') ||
			ABORT_PATTERNS.some((pattern) => pattern.test(combined)))
	) {
		return {
			code: 'aborted',
			title: '操作已取消',
			message: '本次模型请求或任务执行已被取消。',
			suggestion: '如需继续处理，可重新发起当前任务。',
			actions: ['retry'],
			retryable: true,
			...status,
		}
	}

	if (
		primaryStatus === 402 ||
		INSUFFICIENT_BALANCE_PATTERNS.some((pattern) => pattern.test(combined)) ||
		(primaryStatus !== 429 && /quota[_ -]?exceeded/i.test(combined))
	) {
		return {
			code: 'insufficient_balance',
			title: '模型账户余额或额度不足',
			message: '当前模型服务账户余额或可用配额不足，无法继续发起请求。',
			suggestion:
				'请前往服务商控制台充值或检查配额后重试，也可以切换为其他可用模型。',
			actions: ['open_settings', 'switch_model', 'retry'],
			retryable: false,
			...status,
		}
	}

	if (primaryStatus === 401) {
		return {
			code: 'auth_failed',
			title: '模型服务认证失败',
			message: 'API 密钥无效、已过期或缺少认证信息，无法调用所选模型。',
			suggestion: '请在设置中检查 API Key、接口地址和模型权限配置后重试。',
			actions: ['open_settings', 'switch_model', 'retry'],
			retryable: false,
			...status,
		}
	}

	if (isContentPolicyMessage(combined)) {
		return {
			code: 'content_policy',
			title: '内容触发安全审查策略',
			message: '模型或服务端的安全策略拦截了当前请求或生成内容，未能完成输出。',
			suggestion:
				'可尝试对敏感表述进行脱敏确认后重试，或调整提示词与上下文表述，也可切换其他模型。',
			actions: ['desensitize_confirm', 'switch_model', 'retry'],
			retryable: true,
			...status,
		}
	}

	if (primaryStatus === 403) {
		return {
			code: 'auth_failed',
			title: '模型服务拒绝访问',
			message: '当前账号无权访问所选模型或接口。',
			suggestion: '请在服务商控制台检查账号、项目和模型的访问权限。',
			actions: ['open_settings', 'switch_model', 'retry'],
			retryable: false,
			...status,
		}
	}

	if (AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(combined))) {
		return {
			code: 'auth_failed',
			title: '模型服务认证失败',
			message: 'API 密钥无效、已过期或当前账号无访问权限，无法调用所选模型。',
			suggestion: '请在设置中检查 API Key、接口地址和模型权限配置后重试。',
			actions: ['open_settings', 'switch_model', 'retry'],
			retryable: false,
			...status,
		}
	}

	if (UNSUPPORTED_PARAMETER.test(combined)) {
		const parameter =
			info.parameters
				.map(
					(name) => SAFE_PARAMETER.exec(`param: ${JSON.stringify(name)}`)?.[1],
				)
				.find((name) => name !== undefined)
				?.toLowerCase() ?? SAFE_PARAMETER.exec(combined)?.[1]?.toLowerCase()
		return {
			code: 'model_unsupported',
			title: '所选模型不支持请求参数',
			message: parameter
				? `所选模型不支持请求参数 ${parameter}。`
				: '所选模型不支持当前请求的参数。',
			suggestion: '请检查模型选项或更换兼容的模型后重试。',
			actions: ['switch_model', 'open_settings'],
			retryable: false,
			details: parameter
				? { parameter, ...refusal('parameter') }
				: badRequest
					? { refusal: 'parameter' }
					: undefined,
			...status,
		}
	}

	if (
		primaryStatus === 413 ||
		getOverflowPatterns().some((pattern) => pattern.test(combined)) ||
		EXTRA_CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(combined))
	) {
		return {
			code: 'context_overflow',
			title: '上下文长度超出模型限制',
			message:
				'当前对话历史或单次请求携带的文本量超过了所选模型的最大上下文容量。',
			suggestion:
				'请精简输入内容、开启新会话或切换支持更大上下文窗口的模型后重试。',
			actions: ['switch_model', 'retry'],
			retryable: false,
			...status,
		}
	}

	if (
		primaryStatus === 404 ||
		(primaryStatus !== 400 && /not[_ -]?found[_ -]?error/i.test(combined)) ||
		MODEL_MISSING_PATTERNS.some((pattern) => pattern.test(combined))
	) {
		return {
			code: 'model_unsupported',
			title: '找不到所选模型',
			details: refusal('model'),
			message:
				'供应商那边没有这个模型，可能已下架或改名，也可能是接口地址填错。',
			suggestion: '请在设置中重新拉取模型列表，换一个可用的模型后继续。',
			actions: ['switch_model', 'open_settings'],
			retryable: false,
			...status,
		}
	}

	if (MODEL_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(combined))) {
		return {
			code: 'model_unsupported',
			title: '所选模型不支持当前请求',
			details: refusal('request'),
			message: '当前模型不支持本次任务所需的工具调用、推理或输入格式等能力。',
			suggestion: '请在设置中更换兼容的模型后重新运行。',
			actions: ['switch_model', 'open_settings'],
			retryable: false,
			...status,
		}
	}

	if (
		primaryStatus === 429 ||
		(primaryStatus === undefined && RATE_LIMIT.test(combined))
	) {
		return {
			code: 'rate_limited',
			title: '模型请求过于频繁',
			message: '模型服务暂时限制了请求频率。',
			suggestion:
				'已保留此前的成果。换一个模型就能接着做，也可以在设置里降低并发数。',
			actions: ['retry', 'open_settings'],
			retryable: true,
			...status,
		}
	}

	if (timedOut) {
		return {
			code: 'request_timeout',
			title: '模型请求超时',
			message: '在限定时间内没有收到完整响应。',
			suggestion: '已保留此前的成果，点重试会接着做。',
			actions: ['retry'],
			retryable: true,
			...status,
		}
	}

	if (
		(primaryStatus !== undefined && primaryStatus >= 500) ||
		(primaryStatus === undefined && SERVICE_FAILURE.test(combined))
	) {
		if (NO_CHANNEL.test(combined))
			return {
				code: 'service_unavailable',
				title: '所选模型现在用不了',
				message:
					'供应商那边，这个模型没有可用的账号或渠道，多半是额度用完了或暂时停用。',
				suggestion: '换一个模型就能接着做，也可以等额度恢复后再继续。',
				actions: ['switch_model', 'retry'],
				retryable: true,
				details: { noChannel: true },
				...status,
			}
		return {
			code: 'service_unavailable',
			title: '模型服务暂时不可用',
			message: `供应商那边出错了，${said}`,
			suggestion: '已保留此前的成果。等服务恢复后重试，或换一个模型接着做。',
			actions: ['switch_model', 'retry'],
			retryable: true,
			...status,
		}
	}

	if (primaryStatus !== undefined && primaryStatus >= 400) {
		return {
			code: 'http_error',
			title: '模型服务拒绝了请求',
			details: refusal('request'),
			message: `供应商拒绝了这次请求，${said}`,
			suggestion: '请检查接口地址和模型设置，或换一个模型。',
			actions: [],
			retryable: false,
			...status,
		}
	}

	if (
		networkCode ||
		NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(combined)) ||
		(!cancellable && ABORT_PATTERNS.some((pattern) => pattern.test(combined)))
	) {
		return {
			code: 'network_error',
			title: '模型服务连接中断',
			message: networkCode
				? `连接模型服务时，${NETWORK_ERROR_CODES[networkCode]}。`
				: '还没收到完整回复，连接就断了。',
			suggestion: '已保留此前的成果，点重试会接着做。',
			actions: ['retry'],
			retryable: true,
			...status,
		}
	}

	if (INVALID_OUTPUT.test(combined)) {
		return {
			code: 'invalid_output',
			title: '模型输出格式不符',
			message: '返回内容无法按当前步骤要求的格式解析。',
			suggestion: '已保留此前的成果，点重试会接着做。',
			actions: ['retry'],
			retryable: true,
			details: { format: true },
			...status,
		}
	}

	if (INVALID_STATE_PATTERNS.some((pattern) => pattern.test(combined))) {
		return {
			code: 'invalid_state',
			title: '运行状态异常',
			message: '当前任务状态或运行参数不完整，无法继续执行。',
			suggestion: '请检查当前项目与模型配置后重新发起任务。',
			actions: ['open_settings', 'retry'],
			retryable: false,
			...status,
		}
	}
	if (receivedText) {
		return {
			code: 'invalid_output',
			title: '模型回复中途停止',
			message: '回复没有收完，未作为完整结果保存。',
			suggestion: '可以直接继续；重新生成会多用一次额度。',
			actions: ['retry'],
			retryable: true,
			details: { incomplete: true },
		}
	}

	return {
		code: 'unknown',
		title: '这一步出错了',
		message: `这一步没有做完，${said}`,
		suggestion: '已保留此前的成果，点重试会接着做。',
		actions: ['retry'],
		retryable: true,
		...status,
	}
}
