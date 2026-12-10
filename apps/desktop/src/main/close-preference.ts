import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 关闭窗口时该做什么。`ask` 是默认值：首次关闭询问一次，用户勾选
 * 「下次不再提醒」后这一项被固化成 `tray` 或 `quit`。
 */
export type CloseAction = 'ask' | 'tray' | 'quit'

const actions: readonly CloseAction[] = ['ask', 'tray', 'quit']

let storeDir: string | undefined
let cached: CloseAction = 'ask'

export function closePreferenceFile(dir: string) {
	return join(dir, 'close-action')
}

/**
 * 同步读取：关闭事件里不能 await 磁盘再决定，否则点击关闭到窗口真正处理
 * 之间会有一段无反馈的空白。文件只有几个字节，启动时读一次即可。
 */
export function initClosePreference(dir: string): void {
	storeDir = dir
	try {
		const value = readFileSync(closePreferenceFile(dir), 'utf8').trim()
		if ((actions as readonly string[]).includes(value))
			cached = value as CloseAction
	} catch {
		// 还没有偏好的首启：保持 ask，用户第一次关闭时再询问。
	}
}

export function closePreference(): CloseAction {
	return cached
}

export async function persistClosePreference(value: CloseAction): Promise<void> {
	cached = value
	if (!storeDir) return
	await mkdir(storeDir, { recursive: true })
	// tmp + rename：写到一半崩溃时留在磁盘上的仍是旧偏好，而不是一个被截断
	// 的空文件（空文件会让下次启动又退回 ask，等于把用户的选择丢掉）。
	const file = closePreferenceFile(storeDir)
	await writeFile(`${file}.tmp`, value, 'utf8')
	await rename(`${file}.tmp`, file)
}
