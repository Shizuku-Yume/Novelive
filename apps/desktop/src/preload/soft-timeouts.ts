import { creatorSlowError } from '@novelive/creator/contract'

/**
 * 给一次快读调用装上软超时：白名单内的命令超过 `ms` 没有响应即视为
 * 创作端卡住——本地把这次调用按 `creator_slow` 失败（超时后即使用户
 * 或调用方再 cancel，错误码也不再改写），同时触发一次 `onSlow` 通知
 * （同一批超时调用的去重由 preload 主模块负责）。
 *
 * 非白名单命令（生成、导入、模型探测）不使用本助手：它们永远不超时。
 */
export function armSoftTimeout(options: {
	ms: number
	onSlow(): void
	reject(error: { code: string; message: string }): void
}): { cancel(): void; dispose(): void } {
	const timer = setTimeout(() => {
		options.reject({ ...creatorSlowError })
		options.onSlow()
	}, options.ms)
	return {
		/** 用户或调用方主动取消：解除定时器，按 cancelled 走原有路径。 */
		cancel() {
			clearTimeout(timer)
		},
		/** 响应到达（成功或失败）：解除定时器。 */
		dispose() {
			clearTimeout(timer)
		},
	}
}
