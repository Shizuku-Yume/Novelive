import type { CommandError } from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('settings')

export type ReadableError = CommandError & { detail?: string }

export function readableError(error: unknown): ReadableError {
	const failure =
		error && typeof error === 'object' && 'code' in error
			? (error as CommandError)
			: undefined
	const code = failure?.code ?? 'internal'
	// 只有后端已本地化（或含 CJK）的 message 才能直接展示；
	// 英文原文等技术细节只能进折叠的「详细信息」。
	const readable =
		failure?.message &&
		('localized' in failure || /[\u3400-\u9fff]/.test(failure.message))
			? failure.message
			: undefined
	const detail =
		failure?.message && failure.message !== readable
			? failure.message
			: undefined
	const copy: Partial<Record<CommandError['code'], string>> = {
		auth: t('鉴权失败，请检查接口地址、API Key 和模型名。'),
		not_found: t('接口或模型不存在，请检查接口地址和模型名。'),
		network: t(
			'连接中断或服务暂不可用，请检查接口地址、API Key 和模型名后重试。',
		),
		moderation: t('请求被内容审核拒绝。'),
		context_limit: t('内容超出模型的上下文限制，请选择上下文更长的模型。'),
		reasoning_limit: t('模型用完了推理额度，未返回答案。请尝试其他模型。'),
		stale_revision: t('内容已改变，请刷新后重试。'),
		invalid_config:
			readable ?? t('配置无效，请检查接口地址、API Key、模型名和上下文长度。'),
		vision_unsupported:
			readable ??
			t(
				'该角色所选模型不支持图片输入，请在模型设置中开启识图或更换支持识图的模型。',
			),
		unsupported: readable ?? t('当前模型不支持此项。'),
		cancelled: t('已取消测试。'),
		creator_down: t('创作端已断开，重新连接后可再测试。'),
		internal: readable ?? t('操作失败，请重试。'),
	}
	// 模型测试只会产出上面的码；导入／工程错误码不可能出现在这里，
	// 真出现时也退回通用句而不是露枚举值。
	const message = copy[code] ?? readable ?? t('操作失败，请重试。')
	return detail ? { code, message, detail } : { code, message }
}
