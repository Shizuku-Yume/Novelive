/**
 * 工具调用 input/result 在契约里是字符串（序列化 JSON）。显示层宽容读取：
 * 后端历史数据或流式中断可能留下非 JSON 文本，此处不是错误边界，
 * 由调用方决定如何把解析失败呈现给用户。
 */
export function tryParseJson(
	value: unknown,
): { ok: true; value: unknown } | { ok: false; raw: string } {
	if (typeof value !== 'string') return { ok: true, value }
	if (!value) return { ok: true, value: undefined }
	try {
		return { ok: true, value: JSON.parse(value) }
	} catch (error) {
		// JSON.parse 的失败只有 SyntaxError 一种；非 JSON 原文由调用方可见呈现，此处只收窄
		if (error instanceof SyntaxError) return { ok: false, raw: value }
		throw error
	}
}

export const isPlainObject = (
	value: unknown,
): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

/** 面向展示的单行文本化：标量取原文，其余序列化；循环引用等异常输入退回 String() */
export function summarize(value: unknown): string {
	if (typeof value === 'string') return value
	if (typeof value === 'number' || typeof value === 'boolean')
		return String(value)
	if (value === null || value === undefined) return ''
	try {
		return JSON.stringify(value) ?? String(value)
	} catch (error) {
		// JSON.stringify 的失败只有 TypeError（循环引用 / BigInt）一种；展示文本化退回 String()
		if (error instanceof TypeError) return String(value)
		throw error
	}
}

export function readString(
	record: Record<string, unknown>,
	key: string,
): string {
	const value = record[key]
	return typeof value === 'string' ? value : ''
}
