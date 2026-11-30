import { useEffect, useState } from 'react'

/**
 * 用户自选路径的展示：折叠家目录为 `~`，去掉末尾斜杠，
 * 超长路径中间省略。绝不隐藏用户选择的路径本身。
 */

/** 把 `home` 前缀折叠为 `~`，并去掉末尾斜杠。分隔符跟随输入路径。 */
export function collapseHome(path: string, home?: string): string {
	let collapsed = path
	if (home) {
		const prefix = /[/\\]$/.test(home) ? home.slice(0, -1) : home
		// Windows 下盘符大小写、两个方向的斜杠都等价，比较前归一化
		const normalizedPrefix = prefix.toLowerCase().replaceAll('\\', '/')
		const normalizedHead = collapsed
			.slice(0, prefix.length)
			.toLowerCase()
			.replaceAll('\\', '/')
		if (normalizedHead === normalizedPrefix) {
			if (collapsed.length === prefix.length) collapsed = '~'
			else {
				const rest = collapsed.slice(prefix.length)
				if (rest.startsWith('/') || rest.startsWith('\\'))
					collapsed = `~${rest}`
			}
		}
	}
	while (collapsed.length > 1 && /[/\\]$/.test(collapsed))
		collapsed = collapsed.slice(0, -1)
	return collapsed
}

/** 中间省略：保留头尾，中间用 `…` 连接，尽量在路径分隔处断开。 */
export function middleEllipsis(text: string, maxLength: number): string {
	if (text.length <= maxLength) return text
	if (maxLength < 2) return '…'
	const budget = maxLength - 1
	const headBudget = Math.ceil(budget / 2)
	const tailBudget = Math.floor(budget / 2)
	let head = text.slice(0, headBudget)
	let tail = text.slice(text.length - tailBudget)
	const headSlash = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'))
	if (headSlash > 0) head = head.slice(0, headSlash + 1)
	const tailSlash = tail.search(/[\\/]/)
	if (tailSlash >= 0 && tailSlash < tail.length - 1)
		tail = tail.slice(tailSlash + 1)
	return `${head}…${tail}`
}

/**
 * 展示用路径：先折叠家目录，再按 maxLength 中间省略。
 * 传入了 home 才能折叠；折叠后明显变短，通常不再需要省略。
 */
export function formatPath(
	path: string,
	home?: string,
	maxLength = 56,
): string {
	return middleEllipsis(collapseHome(path, home), maxLength)
}

let cachedHome: string | undefined
let pendingHome: Promise<string | undefined> | undefined

/**
 * 读主机快照中的家目录：主进程同步返回，失败就是 IPC 层面的错误，
 * 不缓存，让之后的挂载重试时重新发起。
 */
async function queryHome(): Promise<string | undefined> {
	const state = await window.novelive.host.appState()
	return typeof state.homeDir === 'string' && state.homeDir
		? state.homeDir
		: undefined
}

function loadHome(): Promise<string | undefined> {
	pendingHome ??= queryHome().then(
		(home) => {
			// 查询成功即缓存（包括没有家目录的 web 场景）。
			cachedHome = home
			return cachedHome
		},
		(error: unknown) => {
			// 失败不缓存：清空待定 promise，之后挂载的组件重新查询；
			// 错误继续传播给调用方。
			pendingHome = undefined
			throw error
		},
	)
	return pendingHome
}

/** React hook：主机快照中的家目录，用于 `formatPath` 折叠。 */
export function useHomeDir(): string | undefined {
	const [home, setHome] = useState(cachedHome)
	useEffect(() => {
		let active = true
		// 查询失败时不做本地兜底：家目录折叠只是展示增强，完整路径照常显示；
		// 错误沿浮空 promise 传播，由 shell 的 unhandledrejection 边界转成
		// 创作者可见的提示（多个挂载点的重复 rejection 在边界收敛为一条通知）。
		void loadHome().then((value) => {
			if (active) setHome(value)
		})
		return () => {
			active = false
		}
	}, [])
	return home
}
