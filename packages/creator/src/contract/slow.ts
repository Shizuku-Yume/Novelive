import type { Command } from './index'

/**
 * 快读命令的软超时白名单（唯一的一处定义）。这里的命令都只读本地状态、
 * 正常应在毫秒级返回；超过 `softTimeoutMs` 没有响应意味着创作端事件
 * 循环卡住或死锁，调用方按 `creator_slow` 失败并给出重启入口。
 * 生成、导入、模型探测等本来就慢的命令永远不进这张表——它们没有超时。
 * `editor.open`/`editor.close` 也不进：首次打开要把整本作品的注册图复制进
 * 缓存目录，是秒级的会话生命周期操作而非毫秒级读取——健康的慢不该误报。
 */
export const softTimeoutCommands = [
	'library.list',
	'config.get',
	'usage.list',
	'bible.get',
	'bible.sourceParagraphs',
	'agentTrace.workflows',
	'agentTrace.workflow',
	'agentTrace.item',
	'production.get',
	'production.getQueue',
	'production.playerStatus',
	'production.playerChapter',
	'production.resolveAsset',
	'chat.list',
	'chat.get',
	'editor.snapshot',
	'editor.history',
	'editor.imageRevision',
	'proposal.get',
	'import.target',
	'events.list',
] as const satisfies readonly Command[]

export type SoftTimeoutCommand = (typeof softTimeoutCommands)[number]

/** 快读命令的默认软超时：15 秒。 */
export const softTimeoutMs = 15_000

/** 创作端心跳间隔：进程活着就每 2 秒向主进程报告一次。 */
export const heartbeatIntervalMs = 2_000

/**
 * 主进程看门狗的默认静默容忍：30 秒没有心跳即视为卡住。
 *
 * 不变量（改动创作端时必须守住）：创作端事件循环上的任何同步区段都
 * 不得连续阻塞远超几秒——心跳与命令处理共用同一个循环，长时间同步
 * 阻塞既饿死心跳（误报卡死、误杀健康进程，可能落在 sqlite 提交或工程
 * 文件写入中间）也饿死所有快读命令。目前测得的最差同步区段在亚秒到
 * 个位数秒量级（首次打开的 sqlite 迁移链、needs_attention 候选复制），
 * 30 秒的容忍度把健康进程的误报压到零；真卡死的进程靠软超时横幅
 * （15 秒）先行告知，35 秒内自动恢复可以接受。
 */
export const watchdogTimeoutMs = 30_000

/** 卡住的创作端错误：命令边界与 UI 共用这一份文案。 */
export const creatorSlowError = {
	code: 'creator_slow',
	message: '创作端响应异常缓慢',
} as const

export function isSoftTimeoutCommand(
	command: string,
): command is SoftTimeoutCommand {
	return (softTimeoutCommands as readonly string[]).includes(command)
}

/**
 * 解析软超时时长：`NL_SOFT_TIMEOUT_MS` 只服务于开发桥与端到端测试
 * （把 15 秒压到亚秒级），生产桌面端不传这个变量，固定 15 秒。
 */
export function resolveSoftTimeoutMs(env: {
	NL_SOFT_TIMEOUT_MS?: string | undefined
}): number {
	const override = Number(env.NL_SOFT_TIMEOUT_MS)
	return Number.isSafeInteger(override) && override > 0
		? override
		: softTimeoutMs
}

/**
 * 解析看门狗静默容忍：`NL_WATCHDOG_MS` 同样只服务于开发/测试覆盖。
 */
export function resolveWatchdogTimeoutMs(env: {
	NL_WATCHDOG_MS?: string | undefined
}): number {
	const override = Number(env.NL_WATCHDOG_MS)
	return Number.isSafeInteger(override) && override > 0
		? override
		: watchdogTimeoutMs
}
