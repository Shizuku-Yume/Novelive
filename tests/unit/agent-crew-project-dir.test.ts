import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { creatorCommandError } from '../../packages/creator/src/app/command-errors'
import { createConfigStore } from '../../packages/creator/src/config'
import { commandError } from '../../packages/creator/src/contract'
import { importFileProject } from '../../packages/creator/src/import/bootstrap'
import { humanizeError } from '../../packages/ui/src/format/errors'
import { createTestCipher } from '../fixtures/test-cipher'

// W4 / 任务21 验收项1：全新 HOME 下默认工程目录（文档/Novelive）不存在，
// 第一次「新建并进入制作」也必须直接成功；任何 fs 层错误到达 UI 时
// 只能是本地化文案 + 路径，原始 ENOENT/英文 message 不外泄。

const fixture = new URL(
	'../fixtures/source/txt/multivolume.txt',
	import.meta.url,
)

const temporary: string[] = []
afterEach(async () => {
	for (const directory of temporary.splice(0))
		await rm(directory, { recursive: true, force: true })
})

async function tempHome() {
	const home = await mkdtemp(join(tmpdir(), 'novelive-home-'))
	temporary.push(home)
	return home
}

test('新建工程自动创建不存在的默认目录（含父目录）', async () => {
	const home = await tempHome()
	const previous = process.env.NL_DOCUMENTS_DIR
	process.env.NL_DOCUMENTS_DIR = join(home, 'Documents')
	try {
		const store = createConfigStore(
			join(home, 'userData'),
			createTestCipher(),
			false,
		)
		const config = await store.get()
		if ('configError' in config) throw new Error('config seeding failed')
		const defaultDir = config.projectDir
		expect(defaultDir).toBe(join(home, 'Documents', 'Novelive'))
		// 默认目录及其父目录都不存在——首跑用户的真实状态。
		await expect(stat(defaultDir)).rejects.toMatchObject({ code: 'ENOENT' })

		const result = await importFileProject({
			sourcePath: fixture.pathname,
			folder: defaultDir,
			title: '借潮钟',
		})
		expect(result.status).toBe('ready')
		if (result.status !== 'ready') return
		expect(result.projectDir).toBe(join(defaultDir, '借潮钟'))
		// 工程真实落盘：默认目录被创建，project.db 在内。
		await stat(join(result.projectDir, 'project.db'))
	} finally {
		if (previous === undefined) delete process.env.NL_DOCUMENTS_DIR
		else process.env.NL_DOCUMENTS_DIR = previous
	}
})

test('ENOENT 到达命令边界时本地化为中文说明 + 路径，不露原始码/英文', async () => {
	const home = await tempHome()
	const missing = join(home, 'Documents', 'Novelive')
	let cause: unknown
	try {
		await realpath(missing)
	} catch (error) {
		cause = error
	}
	const wire = creatorCommandError(cause)
	expect(commandError.check(wire)).toBe(true)
	expect(wire.code).toBe('internal')
	expect(wire.message).toContain('找不到文件或目录')
	expect(wire.message).toContain(missing)
	expect(wire.message).not.toMatch(/ENOENT|realpath|no such file/i)
	// UI 侧：主文案是本地化通用句，detail 行只有中文解释和路径。
	const humanized = humanizeError(wire)
	expect(humanized.message).toBe('无法完成操作，请重试。')
	expect(humanized.detail).toContain(missing)
	expect(humanized.detail).not.toMatch(/ENOENT|realpath|no such file/i)
})

test('导入路径中的 fs 失败（父级不是目录）同样本地化', async () => {
	const home = await tempHome()
	const blocker = join(home, 'blocker')
	await writeFile(blocker, 'not a directory')
	const folder = join(blocker, 'Novelive')
	let cause: unknown
	try {
		await importFileProject({
			sourcePath: fixture.pathname,
			folder,
			title: '借潮钟',
		})
	} catch (error) {
		cause = error
	}
	expect(cause).toBeTruthy()
	const wire = creatorCommandError(cause)
	expect(commandError.check(wire)).toBe(true)
	expect(wire.code).toBe('internal')
	expect(wire.message).toContain('路径中的某一环不是文件夹')
	expect(wire.message).not.toMatch(/ENOTDIR|ENOENT|mkdir|not a directory/i)
})

test('非契约错误丢弃原始英文 message', () => {
	const wire = creatorCommandError(
		new Error("ENOENT: no such file or directory, realpath '/x'"),
	)
	expect(wire.code).toBe('internal')
	expect(wire.message).toBe('创作端命令失败')
	expect(wire.message).not.toMatch(/ENOENT|realpath|no such file/i)
})
