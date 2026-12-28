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
	msg('回复没有收完，未作为完整结果保存。'),
	msg('可以直接继续；重新生成会多用一次额度。'),
])
const toolDiagnostics = new Set([
	msg('采用候选图'),
	msg('美术视觉验收'),
	msg('美术验收失败'),
	msg('全书替换文字'),
	msg('写入或更新设定集'),
	msg('写入设定集失败'),
	msg('舞台调度与资产规划'),
	msg('舞台调度规划失败'),
	msg('候选状态或素材已变更，未提交验收意见。'),
	msg('当前会话不能更换正在使用的图。'),
	msg('请先核对结果。重新生成图片可能重复计费。'),
	msg('请核对操作目标和输入内容后再处理。'),
	msg('本章没有这个场景。'),
	msg('此场已交付，不重复写入。'),
	msg('本作配乐清单里没有这首曲目，请核对编号或省略配乐。'),
	msg('替换失败，请核对范围和输入。'),
	msg('舞台指令或资产编号校验未通过。'),
])

export function toolDiagnostic(text: string) {
	return toolDiagnostics.has(text) ? t(text) : text
}

export function failureDisplay(entry: SessionEntryDto) {
	const { card } = entry
	const error = card?.error
	const diagnostic = (text: string) =>
		error?.code === 'tool_error'
			? toolDiagnostic(text)
			: (modelIdleMessage(text) ??
				(modelDiagnostics.has(text) ? t(text) : text))
	const summary = display(card?.summary)
	// 请求编号只供排查，不让它触发整条消息的内部标识过滤。
	const message = display(error?.message?.replace(/请求编号：[\w-]+。/u, ''))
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
		operation: diagnostic(display(error?.operation)),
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
