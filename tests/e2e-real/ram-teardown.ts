import { rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'

export default async function teardown() {
	// The config sets TMPDIR to this invocation's private, verified RAM run.
	const scratch = process.env.TMPDIR
	if (!scratch) return
	const run = dirname(scratch)
	await rm(run, { recursive: true, force: true })
	// Playwright 在 globalTeardown 结束后才写 outputDir/.last-run.json，
	// 进程退出前再同步清一次，内存盘里不留下本次实跑的任何文件。
	process.once('exit', () => {
		try {
			rmSync(run, { recursive: true, force: true })
		} catch {
			// 内存文件系统关机即消，退出时的清理失败无需上报。
		}
	})
}
