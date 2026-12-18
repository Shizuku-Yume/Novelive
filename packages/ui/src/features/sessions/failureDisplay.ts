import type { SessionEntryDto } from '@novelive/creator/contract'
import { display } from '../../format/display'
import { modelIdleMessage } from '../../format/errors'
import { msg, scoped } from '../../i18n'

const t = scoped('sessions')
const modelDiagnostics = new Set([
	msg('模型响应超时'),
	msg('模型上下文已用尽'),
	msg('输入和回复已占满模型的上下文，回复未完成。'),
	msg('请缩短输入，或换用上下文更大的模型后重试。'),
	msg('模型输出被截断'),
	msg('回复达到模型的输出上限，内容不完整。'),
	msg('请在模型设置中提高输出上限，或缩短单次生成的内容。'),
	msg('模型回复中途停止'),
	msg('只收到部分正文，未作为完整结果保存。'),
	msg('请先核对服务商记录和用量，再决定是否重新生成。'),
])
const diagnostic = (text: string) =>
	modelIdleMessage(text) ?? (modelDiagnostics.has(text) ? t(text) : text)

export function failureDisplay(entry: SessionEntryDto) {
	const { card } = entry
	const error = card?.error
	const summary = display(card?.summary)
	// 保留可读的 HTTP 原因；编号在制作队列核对，不让它触发整条消息的内部标识过滤。
	const message = display(
		error?.message
			?.replace(/请求编号：[\w-]+。/u, '')
			.replace(/\bHTTP (\d{3})\b/gu, '状态码 $1'),
	)
	// 旧工具卡的业务原因保存在摘要，通用的异常分类不能替换它或引导去改模型。
	const business =
		!!summary &&
		summary !== message &&
		(error?.code === 'unknown' || error?.code === 'invalid_state')
	const title =
		business || (card?.title && card.title !== error?.title)
			? display(card?.title)
			: error?.code === 'unknown'
				? ''
				: display(error?.title)

	const reason = business
		? summary
		: message || summary || display(entry.displaySummary)
	const suggestion = business ? '' : display(error?.suggestion)
	return {
		title: diagnostic(title),
		operation: display(error?.operation),
		target: display(error?.target),
		step: display(error?.step),
		statusCode: error?.statusCode,
		details: business ? undefined : error?.diagnostic,
		message: reason === title ? '' : diagnostic(reason),
		suggestion:
			suggestion === title || suggestion === reason
				? ''
				: diagnostic(suggestion),
		retry: !error || error.actions.includes('retry'),
		settings:
			!business &&
			(error?.actions.includes('open_settings') ||
				error?.actions.includes('switch_model')),
	}
}
