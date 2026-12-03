import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, test, vi } from 'vitest'

// 宿主端 share IPC（SHR-1/2）：cancel 绕过串行队列真正中止在途导出，
// 进度事件按 operationId 推送到渲染端 webContents。
const state = vi.hoisted(() => ({
	handle: vi.fn(),
	userData: '',
	documents: '',
}))
vi.mock('electron', () => ({
	app: {
		getPath: (name: string) =>
			name === 'userData' ? state.userData : state.documents,
	},
	ipcMain: { handle: state.handle, on: vi.fn() },
	shell: { trashItem: vi.fn() },
}))

const directories: string[] = []
afterEach(async () => {
	vi.resetAllMocks()
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	)
})

async function setup() {
	const root = await mkdtemp(join(tmpdir(), 'novelive-share-host-'))
	directories.push(root)
	state.userData = join(root, 'user-data')
	state.documents = join(root, 'documents')
	const sent: unknown[] = []
	const webContents = {
		mainFrame: {},
		send: (channel: string, payload: unknown) => {
			if (channel === 'novelive:share-progress') sent.push(payload)
		},
	}
	const { installShareIpc } = await import('../../apps/desktop/src/main/share')
	const { FileProgressStore } = await import('../../apps/desktop/src/save-data')
	const { PackageWrites } = await import(
		'../../apps/desktop/src/save-data/package-writes'
	)
	const store = new FileProgressStore(state.userData)
	const writes = new PackageWrites()
	await installShareIpc(
		() => ({ webContents }) as unknown as BrowserWindow,
		store,
		writes,
		() => null,
		() => false,
	)
	const handle = state.handle.mock.calls.find(
		([channel]) => channel === 'novelive:share',
	)?.[1]
	const event = { sender: webContents, senderFrame: webContents.mainFrame }
	return {
		invoke: (input: unknown) => handle(event, input),
		sent,
		root,
	}
}

test('SHR-1: cancel bypasses the serial queue, aborts the in-flight export and reports cancelled', async () => {
	const { invoke, root } = await setup()
	const { writeProject, scope } = await import(
		'../fixtures/work-packages/series'
	)
	const project = join(root, 'project')
	await writeProject(project)
	// 夹具的 project.db 是占位文本；exportProject 会 Project.open 读发布状态，
	// 需要真实数据库（与导入后初始化同一路径）。
	const { initializeExtractedProject } = await import(
		'../../packages/creator/src/share/project'
	)
	await rm(join(project, 'project.db'), { force: true })
	initializeExtractedProject(project)
	// 确定性取消窗口：放大素材让 zip 写入耗时远超一个宏任务，
	// cancel 必然在导出仍在途时到达（小夹具的导出是微秒级竞态）。
	const { writeFile: write, mkdir: mk } = await import('node:fs/promises')
	await mk(join(project, 'assets/style'), { recursive: true })
	await write(
		join(project, 'assets/style/插图.webp'),
		Buffer.alloc(64 * 1024 * 1024, 7),
	)

	// 出口堵住 exportProject 的内部流：导出开始后在途挂起（大导出耗时
	// 行为的缩小版），cancel 必须不排在它后面等死——直接并行到达。
	const exporting = invoke({
		operation: 'export',
		projectRoot: project,
		scope,
		includeSource: false,
		destination: join(root, 'out.novelive'),
		operationId: 'op-export',
	})
	// 等导出注册进 operations（trackOperation 在 case 入口同步执行，
	// 但请求先过队列——用一个已解决的微任务让出）。
	await new Promise((resolve) => setImmediate(resolve))
	const cancelResponse = await invoke({
		operation: 'cancel',
		operationId: 'op-export',
	})
	expect(cancelResponse).toEqual({
		ok: true,
		result: { operation: 'cancel', found: true },
	})
	const exportResponse = await exporting
	// 取消是创作者的选择：导出以 cancelled 失败回报，不是 write_failed。
	expect(exportResponse.ok).toBe(false)
	if (!exportResponse.ok) expect(exportResponse.error.code).toBe('cancelled')
	// 半成品必须清理：目的地没有残留文件。
	const { readdir } = await import('node:fs/promises')
	expect(await readdir(root)).not.toContain('out.novelive')
	expect(
		(await readdir(root)).filter((name) =>
			name.startsWith('.novelive-export-'),
		),
	).toEqual([])
})

test('SHR-1: cancelling an unknown or finished operation reports found false honestly', async () => {
	const { invoke } = await setup()
	await expect(
		invoke({ operation: 'cancel', operationId: 'never-started' }),
	).resolves.toEqual({
		ok: true,
		result: { operation: 'cancel', found: false },
	})
})

test('SHR-1: a cancel for a still-queued operation is recorded and the operation never runs', async () => {
	const { invoke, root, sent } = await setup()
	const { writeProject, scope } = await import(
		'../fixtures/work-packages/series'
	)
	const project = join(root, 'project')
	await writeProject(project)
	const { initializeExtractedProject } = await import(
		'../../packages/creator/src/share/project'
	)
	await rm(join(project, 'project.db'), { force: true })
	initializeExtractedProject(project)
	// 放大素材让操作 A 的导出耗时远超一个宏任务：操作 B 排进队列后，
	// cancel 必须赶在 A 完成之前到达。
	const { writeFile: write, mkdir: mk, stat } = await import('node:fs/promises')
	await mk(join(project, 'assets/style'), { recursive: true })
	await write(
		join(project, 'assets/style/插图.webp'),
		Buffer.alloc(64 * 1024 * 1024, 7),
	)

	// 操作 A 占住串行队列。
	const exportingA = invoke({
		operation: 'export',
		projectRoot: project,
		scope,
		includeSource: false,
		destination: join(root, 'a.novelive'),
		operationId: 'op-a',
	})
	await new Promise((resolve) => setImmediate(resolve))
	// 操作 B 排进队列：若它照跑，b.novelive 会被写出来。
	const exportingB = invoke({
		operation: 'export',
		projectRoot: project,
		scope,
		includeSource: false,
		destination: join(root, 'b.novelive'),
		operationId: 'op-b',
	})
	// cancel 绕过队列直达宿主：op-b 还没注册 controller，回报 found:false，
	// 但取消意图必须被记住——轮到 B 时它绝不能照跑。
	const cancelResponse = await invoke({
		operation: 'cancel',
		operationId: 'op-b',
	})
	expect(cancelResponse).toEqual({
		ok: true,
		result: { operation: 'cancel', found: false },
	})
	// 结束 A：B 排到队列入口，必须直接以 cancelled 回报。
	await invoke({ operation: 'cancel', operationId: 'op-a' })
	const responseA = await exportingA
	expect(responseA.ok).toBe(false)
	const responseB = await exportingB
	expect(responseB.ok).toBe(false)
	if (!responseB.ok) expect(responseB.error.code).toBe('cancelled')
	// B 从未执行：目的地没有 b.novelive，也没有任何 op-b 的进度事件。
	const exists = await stat(join(root, 'b.novelive')).then(
		() => true,
		() => false,
	)
	expect(exists).toBe(false)
	expect(
		sent.filter(
			(progress) =>
				typeof progress === 'object' &&
				progress !== null &&
				'operationId' in progress &&
				progress.operationId === 'op-b',
		),
	).toEqual([])
})
