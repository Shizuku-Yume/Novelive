import type { SessionEntryDto } from '@novelive/creator/contract'
import { display } from '../../format/display'

export function failureDisplay(entry: SessionEntryDto) {
	const { card } = entry
	const error = card?.error
	const summary = display(card?.summary)
	const message = display(error?.message)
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
		title,
		operation: display(error?.operation),
		target: display(error?.target),
		step: display(error?.step),
		statusCode: error?.statusCode,
		message: reason === title ? '' : reason,
		suggestion: suggestion === title || suggestion === reason ? '' : suggestion,
		retry: !error || error.actions.includes('retry'),
		settings:
			!business &&
			(error?.actions.includes('open_settings') ||
				error?.actions.includes('switch_model')),
	}
}
