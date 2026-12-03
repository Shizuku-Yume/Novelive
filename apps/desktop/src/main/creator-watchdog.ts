import { resolveWatchdogTimeoutMs } from '@novelive/creator/contract'

export type CreatorWatchdog = {
	/** 创作端发来一次心跳（进程活着且事件循环在转动）。 */
	beat(): void
	/** 停止计时并清理（创作端退出、被替换或主进程重启它时）。 */
	dispose(): void
}

/**
 * 创作端看门狗：创作端每 2 秒上报一次心跳；超过 `timeoutMs`（默认 30 秒，
 * 测试用 NL_WATCHDOG_MS 压缩）没有任何心跳，说明进程活着但事件循环已经
 * 卡死——按崩溃路径处理（杀掉并走既有重启逻辑），同时通知渲染进程给出
 * 「创作端响应异常缓慢」的提示。卡死不是启动失败，不计入启动熔断的
 * 失败次数。
 */
export function createCreatorWatchdog(options: {
	onStalled(): void
	timeoutMs?: number
}): CreatorWatchdog {
	const timeoutMs = options.timeoutMs ?? resolveWatchdogTimeoutMs(process.env)
	let lastBeat = Date.now()
	let timer: NodeJS.Timeout | undefined
	let stopped = false

	function schedule() {
		timer = setTimeout(
			() => {
				if (stopped) return
				const silence = Date.now() - lastBeat
				if (silence >= timeoutMs) {
					stopped = true
					options.onStalled()
					return
				}
				// 心跳在路上：睡到下一个到期点再查，而不是固定轮询。
				schedule()
			},
			Math.max(1, timeoutMs - (Date.now() - lastBeat)),
		)
	}
	schedule()

	return {
		beat() {
			lastBeat = Date.now()
		},
		dispose() {
			stopped = true
			if (timer !== undefined) {
				clearTimeout(timer)
				timer = undefined
			}
		},
	}
}
