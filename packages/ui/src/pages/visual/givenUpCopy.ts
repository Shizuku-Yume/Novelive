import { localizedMessage } from '../../format/errors'
import { scoped } from '../../i18n'
import type { VisualGroup } from './types'

const t = scoped('visual')

/**
 * 永久性失败（模型不支持 / 内容审核拒绝）停止自动重试后的说明文案。
 * 造型与画风样张共用同一套理由映射与细节折叠规则：已有中文（本地化）
 * 信息直接附在正文，英文技术原文只进折叠详情。
 */
export function givenUpReasonCopy(
	givenUp: NonNullable<VisualGroup['autoRetryGivenUp']>,
	target: 'costume' | 'sample' = 'costume',
): string {
	const summary =
		target === 'sample'
			? givenUp.reason === 'unsupported'
				? t(
						'当前图像模型不支持画风样张的出图要求，已停止自动重试。更换图像模型后会重新自动出图，也可以手动重画。',
					)
				: t(
						'内容审核拒绝了画风样张的出图请求，已停止自动重试。更换图像模型后会重新自动出图，也可以手动重画。',
					)
			: givenUp.reason === 'unsupported'
				? t(
						'当前图像模型不支持该造型的出图要求，已停止自动重试。更换图像模型后会重新自动出图，也可以手动重画。',
					)
				: t(
						'内容审核拒绝了该造型的出图请求，已停止自动重试。更换图像模型后会重新自动出图，也可以手动重画。',
					)
	const localized = localizedMessage(givenUp)
	return localized
		? t('{{summary}}（{{detail}}）', { summary, detail: localized })
		: summary
}

export function rawGivenUpDetail(
	givenUp: VisualGroup['autoRetryGivenUp'],
): string | undefined {
	if (!givenUp || localizedMessage(givenUp)) return undefined
	const trimmed = givenUp.message.trim()
	return trimmed !== '' ? trimmed : undefined
}
