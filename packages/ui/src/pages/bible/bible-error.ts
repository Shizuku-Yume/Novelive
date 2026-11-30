import { type HumanizedError, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'

const t = scoped('bible')

/**
 * 设定集页的命令错误 → 人读提示。`not_found` 在格式层是通用的
 * 「找不到相关内容」，在本页可以更具体到作品或卷，因此换成页内文案；
 * 后端原文只进折叠的 detail。
 */
export function bibleError(failure: unknown): HumanizedError {
	const record =
		failure && typeof failure === 'object'
			? (failure as { code?: unknown; message?: unknown })
			: undefined
	if (record?.code === 'not_found')
		return {
			message: t('工程中找不到这部作品或卷。'),
			...(typeof record.message === 'string' && record.message
				? { detail: record.message }
				: {}),
		}
	return humanizeError(failure)
}
