import type { CommandError } from '@novelive/creator/contract'
import {
	type HumanizedError,
	humanizeError,
	localizedMessage,
} from '../../format/errors'
import { msg, scoped } from '../../i18n'

const t = scoped('settings')

export type TestError = HumanizedError & { code: CommandError['code'] }

// 模型测试只会产出这些码；导入／工程错误码不可能出现在这里，
// 真出现时原样落到 humanizeError 的通用文案，绝不露枚举值。
// 每条都是测试语境：连接检查指向接口地址、API Key 和模型名，
// 取消与断连说的是「测试」而不是生成或工程操作。与通用文案同义的码
// （stale_revision、internal）不在这里重复，直接沿用 humanizeError 的措辞。
const copy: Partial<Record<CommandError['code'], string>> = {
	auth: msg('鉴权失败，请检查接口地址、API Key 和模型名。'),
	not_found: msg('接口或模型不存在，请检查接口地址和模型名。'),
	network: msg(
		'连接中断或服务暂不可用，请检查接口地址、API Key 和模型名后重试。',
	),
	moderation: msg('请求被内容审核拒绝。'),
	context_limit: msg('内容超出模型的上下文限制，请选择上下文更长的模型。'),
	reasoning_limit: msg('模型用完了推理额度，未返回答案。请尝试其他模型。'),
	// vision_unsupported 在通用映射里是 message+hint 两句，而测试的行内状态
	// 只显示一句话，这里保留合并后的单句。
	vision_unsupported: msg(
		'该角色所选模型不支持图片输入，请在模型设置中开启识图或更换支持识图的模型。',
	),
	invalid_config: msg(
		'配置无效，请检查接口地址、API Key、模型名和上下文长度。',
	),
	unsupported: msg('当前模型不支持此项。'),
	cancelled: msg('已取消测试。'),
	creator_down: msg('创作端已断开，重新连接后可再测试。'),
}

/**
 * 设置／欢迎页的命令错误 → 创作者能看懂的一句话。
 * 唯一的码映射在 format/errors 的 humanizeError 里；这里只是它之上的
 * 测试语境覆盖层，透传规则与原来的 readableError 一致：
 * invalid_config／vision_unsupported／unsupported 和表外码优先用后端
 * 已本地化的 message（例如图片测试按能力给出的「图片编辑能力不支持…」），
 * 其余码一律用测试措辞；英文原文等技术细节进折叠的「详细信息」，
 * 已本地化的后端 message 只是正文文案的另一种措辞，不重复进 detail。
 */
export function testError(error: unknown): TestError {
	const failure =
		error && typeof error === 'object' && 'code' in error
			? (error as CommandError)
			: undefined
	const code = failure?.code ?? 'internal'
	const humanized = humanizeError(error)
	const key = copy[code]
	const readable = localizedMessage(error)
	// 与 readableError 相同的优先级：invalid_config／vision_unsupported／
	// unsupported 和表外码的后端具体文案比通用措辞更准，优先作为正文；
	// 其余码一律用测试措辞。
	const passthroughFirst =
		key === undefined ||
		code === 'invalid_config' ||
		code === 'vision_unsupported' ||
		code === 'unsupported'
	const message =
		passthroughFirst && readable !== undefined
			? readable
			: key === undefined
				? humanized.message
				: t(key)
	// 已本地化的后端 message 是正文文案的另一种措辞，不论谁胜出都不进 detail；
	// 英文原文等技术细节照旧进折叠的「详细信息」（与 readableError 一致）。
	const detail = readable !== undefined ? undefined : humanized.detail
	return { message, code, ...(detail ? { detail } : {}) }
}
