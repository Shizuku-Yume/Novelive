import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, test, vi } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import {
	importProject,
	initializeExtractedProject,
	previewExport,
} from '../../packages/creator/src/share/project'
import { projectFiles } from '../../packages/format/src/model'
import { openPackage } from '../../packages/format/src/package/codec'
import { exportPackage } from '../fixtures/work-packages/codec'
import { release as exportProject } from '../fixtures/work-packages/release'

import {
	scope as fixtureScope,
	workA,
	workB,
	workC,
	writeProject,
} from '../fixtures/work-packages/series'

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
	shell: { trashItem: async () => {} },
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
	const hostEvents: unknown[] = []
	const webContents = {
		mainFrame: {},
		send: (channel: string, payload: unknown) => {
			if (channel === 'novelive:share-progress') sent.push(payload)
			if (channel === 'novelive:host-event') hostEvents.push(payload)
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
		hostEvents,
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
	await mk(
		join(
			project,
			'volumes',
			scope.volumeId,
			'works',
			scope.workId,
			'assets/style',
		),
		{ recursive: true },
	)
	await write(
		join(
			project,
			'volumes',
			scope.volumeId,
			'works',
			scope.workId,
			'assets/style/main-visual.webp',
		),
		Buffer.alloc(64 * 1024 * 1024, 7),
	)

	// 出口堵住 exportProject 的内部流：导出开始后在途挂起（大导出耗时
	// 行为的缩小版），cancel 必须不排在它后面等死——直接并行到达。
	const exporting = invoke({
		operation: 'export',
		manifestId: (await previewExport({ projectRoot: project, scope }))
			.manifestId,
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
	await mk(
		join(
			project,
			'volumes',
			scope.volumeId,
			'works',
			scope.workId,
			'assets/style',
		),
		{ recursive: true },
	)
	await write(
		join(
			project,
			'volumes',
			scope.volumeId,
			'works',
			scope.workId,
			'assets/style/main-visual.webp',
		),
		Buffer.alloc(64 * 1024 * 1024, 7),
	)

	// 操作 A 占住串行队列。
	const previewA = await previewExport({ projectRoot: project, scope })
	const previewB = await previewExport({ projectRoot: project, scope })
	const exportingA = invoke({
		operation: 'export',
		manifestId: previewA.manifestId,
		destination: join(root, 'a.novelive'),
		operationId: 'op-a',
	})
	await new Promise((resolve) => setImmediate(resolve))
	// 操作 B 排进队列：若它照跑，b.novelive 会被写出来。
	const exportingB = invoke({
		operation: 'export',
		manifestId: previewB.manifestId,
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

test('W6: export always skips assets/style/local/ but keeps samples and other style assets', async () => {
	// 创作者上传的画风原图只存在于本机，绝不随包发出（W6）：
	// 导出工程带 assets/style/local/x.png（原图）与 assets/style/sample.webp
	// （样本），包内不得出现任何 local/ 条目，样本必须保留——且与
	// includeSource 无关。
	for (const includeSource of [false, true]) {
		const root = await mkdtemp(join(tmpdir(), 'novelive-share-host-'))
		directories.push(root)
		const project = join(root, 'project')
		await writeProject(project)
		await mkdir(join(project, 'assets/style/local'), { recursive: true })
		await writeFile(
			join(project, 'assets/style/local/x.png'),
			'original upload',
		)
		await writeFile(join(project, 'assets/style/sample.webp'), 'sample image')
		const destination = join(root, 'out.novelive')
		await exportPackage({
			projectRoot: project,
			destination,
			scope: fixtureScope,
			includeSource,
		})
		using archive = await openPackage(destination)
		const entries = [...archive.entries()]
		expect(entries.some((path) => path.includes('/local/'))).toBe(false)
		expect(entries).toContain('assets/style/sample.webp')
		// 夹具原有画风参考图仍在包内。
		expect(entries).toContain('assets/style/插图.webp')
	}
})

test('W6: import of a round-trip package drops dangling local/ references and keeps samples', async () => {
	// 往返：导出工程带画风参考（一张样本、一张只存在于 local/ 的原图），
	// 导入为新工程后 bible/style.json 里指向缺失文件的引用被丢弃、指向
	// 样本的引用保留，工程照常可读可继续出图（W6）。
	const scope = fixtureScope
	const root = await mkdtemp(join(tmpdir(), 'novelive-share-host-'))
	directories.push(root)
	const project = join(root, 'project')
	await writeProject(project)
	await mkdir(join(project, 'assets/style/local'), { recursive: true })
	await writeFile(join(project, 'assets/style/local/x.png'), 'original upload')
	await writeFile(join(project, 'assets/style/sample.webp'), 'sample image')
	await mkdir(join(project, 'bible'), { recursive: true })
	await writeFile(
		join(project, 'bible/style.json'),
		JSON.stringify({
			formatVersion: 1,
			entries: [
				{
					id: 'style-main',
					status: 'confirmed',
					description: '柔和水彩',
					references: [
						{ path: 'assets/style/local/x.png', description: '原图' },
						{ path: 'assets/style/sample.webp', description: '样本' },
					],
				},
			],
		}),
	)
	const destination = join(root, 'round-trip.novelive')
	await exportPackage({ projectRoot: project, destination, scope })
	// sanity：包内本就没有 local/ 原图，style.json 里的引用必然悬空——
	// 这正是导入侧必须兜住的情形。
	{
		using archive = await openPackage(destination)
		expect([...archive.entries()].some((p) => p.includes('/local/'))).toBe(
			false,
		)
	}

	using archive = await openPackage(destination)
	const parent = join(root, 'projects-parent')
	const dataDir = join(root, 'user-data')
	await mkdir(parent, { recursive: true })
	const { projectRoot, workIds } = await importProject(archive, parent, dataDir)
	expect(workIds.length).toBeGreaterThanOrEqual(1)
	// 导入工程里没有 local/ 目录。
	const localExists = await stat(join(projectRoot, 'assets/style/local')).then(
		() => true,
		() => false,
	)
	expect(localExists).toBe(false)
	// 样本文件照常落地。
	expect(
		await readFile(join(projectRoot, 'assets/style/sample.webp'), 'utf8'),
	).toBe('sample image')
	// style.json：悬空的原图引用被丢弃，样本引用与描述保留。
	const styleDocument = JSON.parse(
		await readFile(join(projectRoot, 'bible/style.json'), 'utf8'),
	)
	expect(styleDocument.entries).toHaveLength(1)
	expect(styleDocument.entries[0].description).toBe('柔和水彩')
	expect(styleDocument.entries[0].references).toEqual([
		{ path: 'assets/style/sample.webp', description: '样本' },
	])
	// 导入后的工程照常打开读取（Project.open 全流程）。
	{
		using opened = await Project.open(projectRoot)
		const style = await opened.read(projectFiles.style({ level: 'series' }))
		expect(style.entries[0].references).toHaveLength(1)
	}
})

test('W6: include-source export omits wizard/legacy uploads in source/references/ while keeping chapters and EPUB illustrations', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-share-host-'))
	directories.push(root)
	const project = join(root, 'project')
	await writeProject(project)
	await mkdir(join(project, 'source/references'), { recursive: true })
	await mkdir(join(project, 'source/chapters'), { recursive: true })
	await mkdir(join(project, 'source/images'), { recursive: true })
	await mkdir(join(project, 'source/imports/illustrations'), {
		recursive: true,
	})
	await writeFile(
		join(project, 'source/references/visual-01.png'),
		'wizard upload',
	)
	await writeFile(join(project, 'source/references/01.png'), 'legacy upload')
	await writeFile(
		join(project, 'source/references/upload-abc123.png'),
		'workbench upload',
	)
	await writeFile(join(project, 'source/chapters/ch0001.txt'), 'Chapter 1 text')
	await writeFile(join(project, 'source/images/cover.png'), 'epub image')
	await writeFile(
		join(project, 'source/imports/illustrations/illustration-1.png'),
		'epub illustration',
	)
	await writeFile(
		join(project, 'source/references/illustration-1.png'),
		'epub illustration copy',
	)
	for (const includeSource of [false, true]) {
		const destination = join(root, `out-${String(includeSource)}.novelive`)
		await exportPackage({
			projectRoot: project,
			destination,
			scope: fixtureScope,
			includeSource,
		})
		using archive = await openPackage(destination)
		const entries = [...archive.entries()]
		expect(entries).not.toContain('source/references/visual-01.png')
		expect(entries).not.toContain('source/references/01.png')
		expect(entries).not.toContain('source/references/upload-abc123.png')
		expect(entries.includes('source/references/illustration-1.png')).toBe(
			includeSource,
		)
		expect(entries.includes('source/chapters/ch0001.txt')).toBe(includeSource)
		expect(entries.includes('source/images/cover.png')).toBe(includeSource)
		expect(
			entries.includes('source/imports/illustrations/illustration-1.png'),
		).toBe(includeSource)
	}
})

test('W6: import drops dangling character and location references pointing at omitted uploads while keeping surviving references', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-share-host-'))
	directories.push(root)
	const project = join(root, 'project')
	await writeProject(project)
	await mkdir(join(project, 'source/references'), { recursive: true })
	await writeFile(
		join(project, 'source/references/upload-0123456789ab.png'),
		'workbench upload',
	)
	await writeFile(
		join(project, 'source/references/illustration-1.png'),
		'epub illustration copy',
	)
	await mkdir(join(project, 'bible/characters'), { recursive: true })
	await mkdir(join(project, 'bible/locations'), { recursive: true })
	await writeFile(
		join(project, 'bible/characters/ada.json'),
		JSON.stringify({
			formatVersion: 1,
			entries: [
				{
					id: 'ada',
					status: 'confirmed',
					name: 'Ada',
					aliases: [],
					references: [
						{
							path: 'source/references/upload-0123456789ab.png',
							description: '创作者上传 · 全身参考',
						},
					],
				},
			],
		}),
	)
	await writeFile(
		join(project, 'bible/locations/classroom.json'),
		JSON.stringify({
			formatVersion: 1,
			entries: [
				{
					id: 'classroom',
					status: 'confirmed',
					name: '教室',
					description: '午后教室',
					references: [
						{
							path: 'source/references/upload-0123456789ab.png',
							description: '创作者上传 · 场景参考',
						},
						{
							path: 'source/references/illustration-1.png',
							description: '原作插图参考',
						},
					],
				},
			],
		}),
	)
	const destination = join(root, 'char-loc-scrub.novelive')
	await exportPackage({
		projectRoot: project,
		destination,
		scope: fixtureScope,
		includeSource: true,
	})
	using archive = await openPackage(destination)
	const parent = join(root, 'projects-parent')
	const dataDir = join(root, 'user-data')
	await mkdir(parent, { recursive: true })
	const { projectRoot } = await importProject(archive, parent, dataDir)
	using opened = await Project.open(projectRoot)
	const adaDoc = await opened.read(
		projectFiles.character({ level: 'series' }, 'ada'),
	)
	expect(adaDoc.entries[0].references).toBeUndefined()
	const classroomDoc = await opened.read(
		projectFiles.location({ level: 'series' }, 'classroom'),
	)
	expect(classroomDoc.entries[0].references).toEqual([
		{
			path: 'source/references/illustration-1.png',
			description: '原作插图参考',
		},
	])
})

test('import broadcasts library.changed for every installed or updated work', async () => {
	const { invoke, hostEvents, root } = await setup()
	const project = join(root, 'project')
	await writeProject(project)
	await rm(join(project, 'project.db'), { force: true })
	initializeExtractedProject(project)
	// 清空已发布章节标记，避免测试夹具非可编译剧本在更新迁移时触发编译失败。
	const chapterFile = join(
		project,
		`volumes/vol-a/works/${workA}/chapters/ch-1/chapter.json`,
	)
	const chapter = JSON.parse(await readFile(chapterFile, 'utf8'))
	await writeFile(
		chapterFile,
		JSON.stringify({ ...chapter, sceneIds: [], published: false }),
	)

	const v1 = join(root, 'series-v1.novelive')
	await exportProject({
		projectRoot: project,
		destination: v1,
		scope: { level: 'series' },
	})
	const first = await invoke({
		operation: 'import',
		packagePath: v1,
		packageId: (await invoke({ operation: 'inspectImport', packagePath: v1 }))
			.result.packageId,
		approvedUpdates: [],
		operationId: 'op-import-1',
	})
	expect(first.ok).toBe(true)
	expect(hostEvents).toEqual(
		[workA, workB, workC].map((workId) => ({
			seq: 0,
			scope: 'app',
			scopeId: 'library',
			at: expect.any(String),
			event: { type: 'library.changed', payload: { workId } },
		})),
	)

	hostEvents.length = 0
	const v2 = join(root, 'series-v2.novelive')
	await exportProject({
		projectRoot: project,
		destination: v2,
		scope: { level: 'series' },
	})
	const inspect = await invoke({
		operation: 'inspectImport',
		packagePath: v2,
	})
	expect(inspect.ok).toBe(true)
	const approvedUpdates = inspect.result.works.flatMap(
		(entry: {
			relation: string
			work: { workId: string; version: number }
			installedVersion?: number
		}) =>
			entry.relation === 'update'
				? [
						{
							workId: entry.work.workId,
							installedVersion: entry.installedVersion,
							incomingVersion: entry.work.version,
						},
					]
				: [],
	)
	const second = await invoke({
		operation: 'import',
		packagePath: v2,
		packageId: inspect.result.packageId,
		approvedUpdates,
		operationId: 'op-import-2',
	})
	expect(second.ok).toBe(true)
	expect(hostEvents).toEqual(
		[workA, workB, workC].map((workId) => ({
			seq: 0,
			scope: 'app',
			scopeId: 'library',
			at: expect.any(String),
			event: { type: 'library.changed', payload: { workId } },
		})),
	)
})
