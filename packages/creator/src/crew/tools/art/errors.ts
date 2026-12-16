import { classifyRuntimeError, sanitizeCardText } from '../../../agent-runtime'
import { DomainProjectError, isFsError } from '../../../domain/project'
import { DomainScriptError } from '../../../domain/script'

const CARD_UNSAFE_TEXT_RE = /[0-9a-f]{4,}/

/** 卡片可见的错误文案：仅当正文是纯中文（不含内部编号/英文原文）时可直接复用。 */
export function cardSafeMessage(message: string): string | undefined {
	return /[\u3400-\u9fff]/.test(message) && !CARD_UNSAFE_TEXT_RE.test(message)
		? message
		: undefined
}

export function artError<T extends { errorMessage?: string }>(
	message: string,
	details: T,
) {
	return {
		content: [{ type: 'text' as const, text: message }],
		details: {
			...details,
			errorMessage: details.errorMessage ?? cardSafeMessage(message),
		},
		isError: true,
	}
}

const RAW_ERROR_CODE_RE =
	/\b(?:ENOENT|EACCES|EPERM|EISDIR|EEXIST|ECONN\w+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_\w+|E_[A-Z0-9_]+|W_[A-Z0-9_]+|SQLITE_\w+|TypeError|ReferenceError|SyntaxError|RangeError)\b/

export function translateArtError(error: unknown, fallback: string): string {
	if (isFsError(error, 'ENOENT')) {
		return '未找到对应的资产或场景文件，请确认编号与工程目录是否正确。'
	}
	if (isFsError(error, 'EACCES') || isFsError(error, 'EPERM')) {
		return '当前没有读写资产文件的权限，请检查工程目录权限。'
	}
	if (error instanceof DomainScriptError) {
		switch (error.code) {
			case 'invalid_script':
				return '写入舞台指令后剧本语法校验未通过，请检查指令参数与锚点行号。'
			case 'revision_mismatch':
				return '章节剧本版本已发生变更，请先重新读取最新剧本后再试。'
			case 'chapter_not_found':
			case 'scene_not_found':
				return '找不到指定的章节或场景脚本文件，请核对编号。'
		}
	}
	if (error instanceof DomainProjectError) {
		switch (error.code) {
			case 'not_found':
				return '找不到指定的资产或工程记录，请核对编号后重试。'
			case 'invalid_document':
				return '资产或工程文档格式不符合规范，无法完成处理。'
			case 'path_escape':
				return '目标路径超出工程根目录，操作已被安全拦截。'
			default:
				return fallback
		}
	}
	const classified = classifyRuntimeError(error)
	if (classified.code !== 'unknown') {
		return classified.message
	}
	const raw =
		typeof error === 'string'
			? error.trim()
			: error instanceof Error
				? error.message.trim()
				: ''
	if (
		raw.length > 0 &&
		!RAW_ERROR_CODE_RE.test(raw) &&
		!/^\s+at\s+\S+/m.test(raw) &&
		!/\bat\s+\S+\s*\(/.test(raw) &&
		!raw.startsWith('{') &&
		!raw.startsWith('[')
	) {
		return /[㐀-䶿一-鿿豈-﫿]/u.test(raw) ? sanitizeCardText(raw) : fallback
	}
	return fallback
}
