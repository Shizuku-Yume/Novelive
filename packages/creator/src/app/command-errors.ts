import { type CommandErrorCode, commandErrorCodes } from '../contract/errors'
import { crewRoleTitles } from '../contract/refs'
import { type CommandError, commandError } from '../contract/transport'

const COMMAND_ERROR_CODE_SET = new Set<string>(commandErrorCodes)

const STACK_LINE_RE = /^\s+at\s+.*$/gm
const RAW_ERROR_CODE_RE =
	/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+|SQLITE_\w+|TypeError|ReferenceError|SyntaxError|RangeError)\b:?/g
const CJK_RE = /[\u4e00-\u9fff]/

const DEFAULT_FALLBACK_BY_CODE: Partial<Record<CommandErrorCode, string>> = {
	auth: '模型服务身份验证失败，请检查设置中的密钥。',
	not_found: '找不到相关内容，请刷新后重试。',
	unsupported: '当前模型或版本不支持此操作。',
	network: '无法连接模型服务，请检查网络后重试。',
	moderation: '内容未通过安全审核，请调整描述后重试。',
	invalid_config: '配置参数无效，请检查设置后重试。',
	vision_unsupported: '当前所选模型不支持图片输入。',
	context_limit: '上下文长度超出模型限制，请精简内容或更换更大上下文模型。',
	reasoning_limit: '模型未能在当前推理上限内给出结果，请重试。',
	stale_revision: '内容刚在别处更新过，请刷新后重试。',
	cancelled: '操作已取消。',
	validation: '输入参数不符合要求，请检查后重试。',
	invalid_state: '当前状态不支持此操作，请刷新后重试。',
	invalid_document: '工程数据结构无效或不完整，无法完成操作。',
	unsupported_database: '当前工程数据库版本不受支持，请升级应用后重试。',
	tool_loop_stall: '角色连续重复调用同一工具未取得进展，已自动中止。',
	model_stream_idle: '模型响应长时间空闲，已中止本次请求。',
	model_repetition_stall: '模型输出陷入重复循环，已自动中止。',
	insufficient_balance: '模型服务余额或额度不足，请充值或更换模型。',
	role_boundary: '当前角色无权执行该操作或访问指定范围。',
	proposal_conflict: '该提案已被处理或目标内容已更新，无法执行当前操作。',
	attachment_invalid: '附件无效或路径不合法，请重新选择图片。',
	internal: '操作未能完成，请重试。',
}

function fallbackForCode(code: CommandErrorCode): string {
	return DEFAULT_FALLBACK_BY_CODE[code] ?? '操作未能完成，请重试。'
}

function stripJsonBlocks(text: string): string {
	let out = ''
	let depthCurly = 0
	let depthSquare = 0
	let inString = false
	let escaped = false
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i]
		if (inString) {
			if (escaped) {
				escaped = false
			} else if (ch === '\\') {
				escaped = true
			} else if (ch === '"') {
				inString = false
			}
			if (depthCurly === 0 && depthSquare === 0) {
				out += ch
			}
			continue
		}
		if (ch === '"') {
			inString = true
			if (depthCurly === 0 && depthSquare === 0) {
				out += ch
			}
			continue
		}
		if (ch === '{') {
			depthCurly += 1
			continue
		}
		if (ch === '}') {
			if (depthCurly > 0) depthCurly -= 1
			continue
		}
		if (ch === '[') {
			depthSquare += 1
			continue
		}
		if (ch === ']') {
			if (depthSquare > 0) depthSquare -= 1
			continue
		}
		if (depthCurly === 0 && depthSquare === 0) {
			out += ch
		}
	}
	return out
}

export function sanitizeCrewErrorMessage(
	raw: string | undefined,
	fallback: string,
): string {
	if (!raw) return fallback
	let cleaned = raw.replace(STACK_LINE_RE, '').replace(RAW_ERROR_CODE_RE, '')
	if (cleaned.includes('{') || cleaned.includes('[')) {
		cleaned = stripJsonBlocks(cleaned)
	}
	cleaned = cleaned
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.join(' ')
		.replace(/\s{2,}/g, ' ')
		.trim()
	if (!cleaned || !CJK_RE.test(cleaned)) {
		return fallback
	}
	return cleaned
}

// Node 文件系统错误（ErrnoException）的 errno → 中文病因。
// 原始 code / syscall / 英文 message 永不进契约 DTO：详情只给中文解释和路径。
const FS_ERRNO_REASONS_ZH: Record<string, string> = {
	EACCES: '没有权限访问该位置',
	EPERM: '没有权限执行该操作',
	ENOENT: '找不到文件或目录',
	ENOTDIR: '路径中的某一环不是文件夹',
	EISDIR: '目标是文件夹而不是文件',
	EEXIST: '该位置已存在同名文件或文件夹',
	ENOSPC: '磁盘空间不足，无法写入',
	EDQUOT: '磁盘配额已用尽',
	EROFS: '该位置位于只读文件系统',
	EBUSY: '文件或文件夹正被占用',
	ELOOP: '路径中存在循环的链接',
	ENAMETOOLONG: '路径或文件名过长',
	EMFILE: '打开的文件数量已达上限',
	ENFILE: '系统打开的文件数量已达上限',
	EXDEV: '无法跨设备移动该文件',
}

function fsErrorDetail(error: unknown): string | undefined {
	if (typeof error !== 'object' || error === null) return undefined
	const candidate = error as { code?: unknown; path?: unknown; dest?: unknown }
	const code = typeof candidate.code === 'string' ? candidate.code : undefined
	const reason = code ? FS_ERRNO_REASONS_ZH[code] : undefined
	if (!reason) return undefined
	const target =
		typeof candidate.path === 'string' && candidate.path !== ''
			? candidate.path
			: typeof candidate.dest === 'string' && candidate.dest !== ''
				? candidate.dest
				: undefined
	return target ? `${reason}：${target}` : reason
}

/**
 * 「internal」命令错误的本地化详情：fs 层抛出的 ErrnoException 给中文
 * 病因 + 路径（ENOENT/realpath/英文 message 不外泄）；其余异常只保留
 * 清洗后仍为中文的文案。返回 undefined 表示没有可展示的细节，
 * 调用方退回裸的「创作端命令失败」。
 */
function internalErrorDetail(error: unknown): string | undefined {
	const fs = fsErrorDetail(error)
	if (fs) return fs
	const raw =
		error instanceof Error
			? error.message
			: typeof error === 'string'
				? error
				: undefined
	return sanitizeCrewErrorMessage(raw, '') || undefined
}

interface AgentRuntimeErrorLike {
	name?: unknown
	code?: unknown
	message?: unknown
	structured?: {
		code?: unknown
		message?: unknown
		details?: { refusal?: unknown; words?: unknown }
	}
}

function mapAgentRuntimeCode(code: string): CommandErrorCode {
	switch (code) {
		case 'auth_failed':
			return 'auth'
		case 'context_overflow':
			return 'context_limit'
		case 'content_policy':
			return 'moderation'
		case 'model_unsupported':
			return 'unsupported'
		case 'rate_limited':
		case 'service_unavailable':
			return code
		case 'network_error':
			return 'network'
		case 'aborted':
			return 'cancelled'
		case 'invalid_state':
			return 'invalid_state'
		case 'tool_loop_stall':
			return 'tool_loop_stall'
		case 'model_stream_idle':
			return 'model_stream_idle'
		case 'model_repetition_stall':
			return 'model_repetition_stall'
		case 'insufficient_balance':
			return 'insufficient_balance'
		default:
			return 'internal'
	}
}

const ROLE_NAMES_ZH: Readonly<Record<string, string>> = crewRoleTitles

function isStructuredCrewSourceError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false
	const name = 'name' in error ? error.name : undefined
	return (
		name === 'AgentRuntimeError' ||
		name === 'RoleBoundaryError' ||
		name === 'DomainProjectError' ||
		name === 'DomainScriptError' ||
		name === 'DomainAssetError'
	)
}

/**
 * Maps AgentRuntimeError, RoleBoundaryError, DomainProjectError, DomainScriptError,
 * DomainAssetError, and unknown failures to sanitized CommandError payloads.
 */
export function toCrewCommandError(error: unknown): CommandError {
	if (typeof error === 'object' && error !== null) {
		const candidate = error as AgentRuntimeErrorLike & {
			role?: unknown
			kind?: unknown
			target?: unknown
		}
		const name = typeof candidate.name === 'string' ? candidate.name : undefined

		if (
			name === 'AgentRuntimeError' ||
			(candidate.structured &&
				typeof candidate.structured === 'object' &&
				typeof candidate.structured.code === 'string')
		) {
			const rawCode =
				typeof candidate.structured?.code === 'string'
					? candidate.structured.code
					: typeof candidate.code === 'string'
						? candidate.code
						: 'unknown'
			const mappedCode = mapAgentRuntimeCode(rawCode)
			const kind = candidate.structured?.details?.refusal
			const words = candidate.structured?.details?.words
			const rawMsg =
				typeof candidate.structured?.message === 'string'
					? candidate.structured.message
					: typeof candidate.message === 'string'
						? candidate.message
						: undefined
			return {
				code: mappedCode,
				message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode(mappedCode)),
				...(kind === 'model' || kind === 'parameter' || kind === 'request'
					? {
							refusal: {
								kind,
								...(typeof words === 'string' ? { words } : {}),
							},
						}
					: {}),
			}
		}

		if (name === 'RoleBoundaryError') {
			const roleKey =
				typeof candidate.role === 'string' ? candidate.role : undefined
			const roleLabel =
				(roleKey ? ROLE_NAMES_ZH[roleKey] : undefined) ?? roleKey ?? '当前角色'
			const rawMsg =
				typeof candidate.message === 'string' ? candidate.message : undefined
			const defaultMsg = `角色「${roleLabel}」没有权限执行此操作。`
			return {
				code: 'role_boundary',
				message: sanitizeCrewErrorMessage(rawMsg, defaultMsg),
			}
		}

		if (name === 'DomainProjectError' && typeof candidate.code === 'string') {
			const rawMsg =
				typeof candidate.message === 'string' ? candidate.message : undefined
			let mappedCode: CommandErrorCode = 'internal'
			switch (candidate.code) {
				case 'unsupported_database':
					mappedCode = 'unsupported_database'
					break
				case 'invalid_attachment':
				case 'path_escape':
					mappedCode = 'attachment_invalid'
					break
				case 'invalid_document':
					mappedCode = 'invalid_document'
					break
				case 'not_found':
					mappedCode = 'not_found'
					break
				case 'conflict':
					mappedCode = 'proposal_conflict'
					break
				default:
					mappedCode = 'internal'
			}
			return {
				code: mappedCode,
				message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode(mappedCode)),
			}
		}

		if (name === 'DomainScriptError' && typeof candidate.code === 'string') {
			const rawMsg =
				typeof candidate.message === 'string' ? candidate.message : undefined
			let mappedCode: CommandErrorCode = 'internal'
			switch (candidate.code) {
				case 'revision_mismatch':
					mappedCode = 'stale_revision'
					break
				case 'scene_not_found':
				case 'chapter_not_found':
					mappedCode = 'not_found'
					break
				case 'invalid_script':
					mappedCode = 'validation'
					break
				default:
					mappedCode = 'internal'
			}
			return {
				code: mappedCode,
				message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode(mappedCode)),
			}
		}

		if (name === 'DomainAssetError' && typeof candidate.code === 'string') {
			const rawMsg =
				typeof candidate.message === 'string' ? candidate.message : undefined
			let mappedCode: CommandErrorCode = 'internal'
			switch (candidate.code) {
				case 'asset_not_found':
				case 'candidate_not_found':
				case 'file_missing':
					mappedCode = 'not_found'
					break
				case 'candidate_stale':
				case 'candidate_closed':
					mappedCode = 'invalid_state'
					break
				case 'invalid_image':
					mappedCode = 'validation'
					break
				default:
					mappedCode = 'internal'
			}
			return {
				code: mappedCode,
				message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode(mappedCode)),
			}
		}

		if (
			typeof candidate.code === 'string' &&
			COMMAND_ERROR_CODE_SET.has(candidate.code)
		) {
			const code = candidate.code as CommandErrorCode
			const rawMsg =
				typeof candidate.message === 'string' ? candidate.message : undefined
			return {
				code,
				message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode(code)),
				...(commandError.check(error) && error.preflight
					? { preflight: error.preflight }
					: {}),
			}
		}
	}

	const rawMsg =
		error instanceof Error
			? error.message
			: typeof error === 'string'
				? error
				: undefined
	return {
		code: 'internal',
		message: sanitizeCrewErrorMessage(rawMsg, fallbackForCode('internal')),
	}
}

export function creatorCommandError(error: unknown): CommandError {
	if (isStructuredCrewSourceError(error)) {
		return toCrewCommandError(error)
	}
	const failure =
		error instanceof Error && 'code' in error
			? { code: error.code, message: error.message }
			: error
	if (commandError.check(failure)) return failure
	// The wire shape has no detail slot, so the original failure rides the
	// message field after the localized prefix — but only after localized
	// mapping: filesystem errors become a Chinese cause plus the path,
	// other failures keep only already-Chinese detail. Raw errno codes,
	// syscall names and English messages never reach the UI.
	const detail = internalErrorDetail(error)
	return {
		code: 'internal',
		message: detail ? `创作端命令失败：${detail}` : '创作端命令失败',
	}
}
