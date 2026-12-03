import { humanizeError } from '../../format/errors'

export type EditorPageError = { text: string; detail?: string; code?: string }

/** 编辑器自己拼好的本地化错误：run() 里不再经 humanizeError 改写。 */
export class LocalizedError extends Error {}

/** 后端抛出的错误先经 humanizeError 本地化；已是本地句子的原文保留。 */
export function toPageError(cause: unknown): EditorPageError {
	if (cause instanceof LocalizedError) return { text: cause.message }
	const humanized = humanizeError(cause)
	const code =
		cause &&
		typeof cause === 'object' &&
		'code' in cause &&
		typeof cause.code === 'string'
			? cause.code
			: undefined
	return {
		text: humanized.message,
		detail: humanized.detail,
		...(code ? { code } : {}),
	}
}
