import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

// 单元/集成测试共用的临时目录账本。凡是 mkdtemp 出来的目录都在创建
// 当行交给 trackTemp 登记：afterAll 删除之外，进程退出钩子
// （beforeExit/exit，含 worker 被中断、测试超时强杀场景）同步再清一遍。
// 设 KEEP_TEST_TMP=1 可保留现场用于调试，路径会打印到 stderr。
const registered = new Set<string>()

function clean(directory: string) {
	if (!registered.delete(directory)) return
	if (process.env.KEEP_TEST_TMP) {
		console.error(`KEEP_TEST_TMP: retaining ${directory}`)
		return
	}
	rmSync(directory, { recursive: true, force: true })
}

function sweep() {
	for (const directory of [...registered]) clean(directory)
}

afterAll(sweep)
process.once('beforeExit', sweep)
process.once('exit', sweep)

/**
 * 登记一个已存在的临时目录，交给退出钩子/afterAll 统一删除。
 * 返回原路径，方便 `trackTemp(await mkdtemp(...))` 一行写法。
 */
export function trackTemp<T extends string>(directory: T): T {
	registered.add(directory)
	return directory
}

/** 在 tmpdir() 下创建并登记一个临时目录（一行替代 mkdtemp+push）。 */
export async function tempdir(prefix: string): Promise<string> {
	return trackTemp(await mkdtemp(join(tmpdir(), prefix)))
}

/** 忘记某个已登记的目录（例如测试中途已自行删除或有意移交所有权）。 */
export function untrackTemp(directory: string): void {
	registered.delete(directory)
}
