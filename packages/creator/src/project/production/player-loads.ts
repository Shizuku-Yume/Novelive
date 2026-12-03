import type { ProductionHost } from './types'

/**
 * CON-2 的播放器加载账本：player/playerStatus 是按 workId 记在 host 上的
 * 在途读取，release(workId) 必须让它们在释放返回之前全部了结——
 * `library.remove(trash)` 会把工程目录挪进回收站、import.revise 卷合并
 * 会在加载半途中重写卷文件，慢一拍的素材拷贝对着被改写/被挪走的工程
 * 继续跑就是读一半写一半的文件。
 *
 * 语义：
 * - release 开始时还没落地的加载，结果一律作废：跑完（拷贝并发有界，
 *   迟早完）之后以 typed `cancelled` 拒绝，调用方绝不会拿到跨越释放点
 *   拼出来的章节数据；UI 侧的 latest-wins 生成计数本来就会丢掉它。
 * - release 等待所有在途加载 settle 才返回，返回值就是「再没有读者
 *   握着这个工程」的硬保证。
 * - settle 窗口内（释放进行中）新到达的加载直接 typed `cancelled`
 *   拒绝，不进账本；释放完成后 binding 已遗忘，后来的加载走既有的
 *   not_found 路径，无需账本干预。
 */

export type PlayerLoadLedger = {
	/** 在途加载集合（元素即 running promise 本身）。 */
	readonly loads: Set<Promise<unknown>>
	/** 释放进行中：新加载不得开始，直接 cancelled。 */
	blocked: boolean
	/** 释放已触及：落地的结果必须作废成 typed cancelled。 */
	invalidated: boolean
}

const released = () => ({ code: 'cancelled', message: '作品已释放' })

export function trackPlayerLoad<T>(
	host: ProductionHost,
	workId: string,
	load: () => Promise<T>,
): Promise<T> {
	let ledger = host.playerLoads.get(workId)
	if (ledger?.blocked) return Promise.reject(released())
	if (!ledger) {
		ledger = { loads: new Set(), blocked: false, invalidated: false }
		host.playerLoads.set(workId, ledger)
	}
	const current = ledger
	const running = load()
	current.loads.add(running)
	return running.then(
		(value) => {
			current.loads.delete(running)
			if (current.invalidated) throw released()
			return value
		},
		(cause) => {
			current.loads.delete(running)
			// 作废之后，失败本身也是不可信的：读取撞上了卷合并重写/
			// 回收站挪目录的窗口，裸 ENOENT 既不是用户可解释的 typed
			// 错误，也不该泄漏释放竞争的内部细节——统一折算成 typed
			// cancelled，与结果被作废的加载同一结局。
			if (current.invalidated) throw released()
			throw cause
		},
	)
}

/** release 的内部步骤：作废并等待该作品全部在途播放器加载。 */
export async function settlePlayerLoads(host: ProductionHost, workId: string) {
	const ledger = host.playerLoads.get(workId)
	if (!ledger) return
	ledger.blocked = true
	ledger.invalidated = true
	await Promise.allSettled([...ledger.loads])
	if (host.playerLoads.get(workId) === ledger) host.playerLoads.delete(workId)
}
