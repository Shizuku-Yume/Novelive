import { randomBytes } from 'node:crypto'
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createAesGcmCipher } from '../../packages/creator/src/config'
import {
	importTxtProject,
	isImportReviewPending,
	resumeImportWizard,
	reviseTxtProject,
} from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { projectFiles } from '../../packages/format/src/model'

const temporary: string[] = []
afterEach(async () => {
	for (const directory of temporary.splice(0))
		await rm(directory, { recursive: true, force: true })
})

async function workspace() {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-resume-'))
	temporary.push(directory)
	return directory
}

const source =
	'第一卷 出发\n第一章 门\n她推开门。\n\n风从门外灌进来。\n第二章 路\n她沿路走。\n\n天黑了。'

/**
 * IMP-1：向导中途退出（应用重启/渲染端重载）后，工程还在、绑定还在、
 * 核对尚未完成——import.resume 必须能从导入报告完整重建 wizard 视图，
 * 继续核对而不是从头再来。
 */
test('resume rebuilds the wizard after a mid-wizard restart and clears reviewPending after revise', async () => {
	const dir = await workspace()
	const projects = join(dir, 'projects')
	await rm(projects, { recursive: true, force: true })
	const sourcePath = join(dir, 'book.txt')
	await writeFile(sourcePath, source)
	const first = await importTxtProject({
		sourcePath,
		folder: dir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	expect(first.status).toBe('ready')
	if (first.status !== 'ready') return

	// 核对前：reviewPending 为真。
	using project = await Project.open(first.projectDir)
	expect(await isImportReviewPending(project, first.workId)).toBe(true)

	// “重启”后直接读工程目录重建向导：布局、插图选择与建议划分都在。
	const resumed = await resumeImportWizard(first.projectDir)
	expect(resumed.status).toBe('ready')
	if (resumed.status !== 'ready') return
	expect(resumed.workId).toBe(first.workId)
	expect(resumed.projectDir).toBe(first.projectDir)
	expect(resumed.layout).toEqual(first.layout)
	expect(resumed.paragraphs).toBe(first.paragraphs)
	expect(resumed.format).toBe('txt')

	// 核对路径的 revise 完成后：reviewed 落盘，reviewPending 变 false。
	const revised = await reviseTxtProject(
		first.projectDir,
		resumed.layout,
		resumed.selectedIllustrations,
	)
	expect(revised.status).toBe('ready')
	using after = await Project.open(first.projectDir)
	expect(await isImportReviewPending(after, first.workId)).toBe(false)
})

test('resume refuses a project whose production already started', async () => {
	const dir = await workspace()
	const sourcePath = join(dir, 'book.txt')
	await writeFile(sourcePath, source)
	const first = await importTxtProject({
		sourcePath,
		folder: dir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	if (first.status !== 'ready') throw new Error('import failed')
	using project = await Project.open(first.projectDir)
	// 模拟制作开始：写一行 chapter 任务行（与 scheduler 同表）。
	project.database
		.prepare(
			'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
		)
		.run(first.workId, '旅途')
	project.database
		.prepare(
			`INSERT INTO chapter (work_id, chapter_id, ord, volume_ord)
			 VALUES (?, 'ch0001', 0, 0)`,
		)
		.run(first.workId)
	const resumed = await resumeImportWizard(first.projectDir)
	expect(resumed.status).toBe('error')
	if (resumed.status !== 'error') return
	expect(resumed.code).toBe('relayout_volume_added')
})

/**
 * IMP-3 / IPC-11：取消 import.file 后既不留工程文件夹也不留绑定。
 * 驱动真实 runtime 的 registry（绑定写入走 production.remember），
 * 在 import 在途时 abort，之后检查磁盘与绑定目录都干净。
 */
test('cancelling import.file leaves no project folder and no binding', async () => {
	const dir = await workspace()
	const dataDir = join(dir, 'data')
	const projectsDir = join(dir, 'projects')
	const sourcePath = join(dir, 'book.txt')
	// 足够大的原文让读取+解析跨越多次事件循环，取消有机会落在中段。
	await writeFile(sourcePath, source.repeat(400))
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createAesGcmCipher(randomBytes(32)),
		keychainAvailable: false,
	})
	try {
		const controller = new AbortController()
		const events: string[] = []
		runtime.attachEventSink((frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'import.progress'
			)
				events.push(frame.envelope.event.payload.stage)
		})
		const pending = runtime.registry.run(
			'import.file',
			{
				sourcePath,
				folder: projectsDir,
				title: '旅途',
				encoding: 'utf-8',
				references: [],
			},
			controller.signal,
		)
		// 首个 await 落地前取消：信号在任何阶段边界都应生效。
		controller.abort()
		await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
		// 工程文件夹不存在（根本没创建或已回滚）。
		const entries = await readdir(dir)
		expect(entries).not.toContain('projects')
		// 绑定目录没有任何作品绑定残留。
		const bindings = await readdir(join(dataDir, 'projects')).catch(
			(error: { code?: string }) =>
				error.code === 'ENOENT' ? [] : Promise.reject(error),
		)
		expect(bindings).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})

/**
 * 取消已经发生部分写入的情况：即便 import 走到写工程阶段后被 abort，
 * 回滚也必须抹掉整个工程目录（IMP-3 的语义是“取消像什么都没发生”）。
 */
test('aborting mid-import rolls back a partially written project', async () => {
	const dir = await workspace()
	const sourcePath = join(dir, 'book.txt')
	await writeFile(sourcePath, source.repeat(200))
	const controller = new AbortController()
	controller.abort()
	const result = await importTxtProject({
		sourcePath,
		folder: dir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
		signal: controller.signal,
	}).catch((error: unknown) => error)
	expect(result).toMatchObject({ code: 'cancelled' })
	expect((await readdir(dir)).sort()).toEqual(['book.txt'])
})

/**
 * IMP-3 / IPC-11 加入路径：取消命中 join 的章写循环中段时，已落盘的卷
 * 目录/章节文本必须整体回滚——series.json 不含 joined-* 卷、磁盘没有
 * staged 残留、书库绑定目录干净。cancel 不能解出 joined 又留下半个系列。
 */
test('aborting mid-join rolls back staged volumes, series.json and bindings', async () => {
	const dir = await workspace()
	const dataDir = join(dir, 'data')
	const projectsDir = join(dir, 'projects')
	await mkdir(projectsDir, { recursive: true })
	const firstSource = join(dir, 'first.txt')
	await writeFile(firstSource, source.repeat(10))
	const initial = await importTxtProject({
		sourcePath: firstSource,
		folder: projectsDir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	if (initial.status !== 'ready') throw new Error('initial import failed')
	// 多卷多章的大原文：abort 落在首章写入时的 spy 里，join 的章循环
	// 才走了一小步——后面每个边界检查都必须命中取消。
	const joinSource = join(dir, 'sequel.txt')
	await writeFile(
		joinSource,
		'第二卷 归途\n第一章 桥\n她走过桥。\n\n桥下水急。\n第二章 山\n她翻过山。\n\n风很大。\n第三卷 终点\n第三章 门\n她回到家。',
	)
	const seriesBefore = await readFile(
		join(initial.projectDir, 'series.json'),
		'utf8',
	)
	const seriesId = (JSON.parse(seriesBefore) as { seriesId: string }).seriesId
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createAesGcmCipher(randomBytes(32)),
		keychainAvailable: false,
	})
	const controller = new AbortController()
	const writeProjectFile = Project.prototype.writeFile
	const tripwire = vi
		.spyOn(Project.prototype, 'writeFile')
		.mockImplementation(async function (this: Project, path, value) {
			if (
				typeof path === 'string' &&
				path.includes('joined-') &&
				path.endsWith('.txt') &&
				!controller.signal.aborted
			)
				controller.abort()
			return writeProjectFile.call(this, path, value)
		})
	try {
		const events: string[] = []
		runtime.attachEventSink((frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'import.progress'
			)
				events.push(frame.envelope.event.payload.stage)
		})
		const pending = runtime.registry.run(
			'import.file',
			{
				sourcePath: joinSource,
				folder: initial.projectDir,
				title: '旅途',
				encoding: 'utf-8',
				references: [],
				join: { projectDir: initial.projectDir, seriesId },
			},
			controller.signal,
		)
		await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
		// IMP-3：join 的进度不能冻在 2/4——build 在写入前已经发布。
		expect(events).toEqual(['read', 'parse', 'build'])
		// series.json 与磁盘与绑定全部回到 join 前的样子。
		expect(
			await readFile(join(initial.projectDir, 'series.json'), 'utf8'),
		).toBe(seriesBefore)
		using project = await Project.open(initial.projectDir)
		const series = await project.read(projectFiles.series)
		expect(series.volumeIds.some((id) => id.startsWith('joined-'))).toBe(false)
		for (const area of ['volumes', 'source/imports']) {
			const entries = await readdir(join(initial.projectDir, area)).catch(
				(error: { code?: string }) =>
					error.code === 'ENOENT' ? [] : Promise.reject(error),
			)
			expect(entries.filter((entry) => entry.startsWith('joined-'))).toEqual([])
		}
		const bindings = await readdir(join(dataDir, 'projects')).catch(
			(error: { code?: string }) =>
				error.code === 'ENOENT' ? [] : Promise.reject(error),
		)
		expect(bindings).toEqual([])
	} finally {
		tripwire.mockRestore()
		await runtime.shutdown()
	}
})

/**
 * 完整 join 的进度契约：四个阶段按序发布，进度条不会在写入期冻住。
 */
test('join publishes all four progress stages in order', async () => {
	const dir = await workspace()
	const dataDir = join(dir, 'data')
	const projectsDir = join(dir, 'projects')
	await mkdir(projectsDir, { recursive: true })
	const firstSource = join(dir, 'first.txt')
	await writeFile(firstSource, source.repeat(10))
	const initial = await importTxtProject({
		sourcePath: firstSource,
		folder: projectsDir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	if (initial.status !== 'ready') throw new Error('initial import failed')
	const joinSource = join(dir, 'sequel.txt')
	await writeFile(joinSource, '第二卷 归途\n第一章 桥\n她走过桥。')
	const seriesId = (
		JSON.parse(
			await readFile(join(initial.projectDir, 'series.json'), 'utf8'),
		) as { seriesId: string }
	).seriesId
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createAesGcmCipher(randomBytes(32)),
		keychainAvailable: false,
	})
	try {
		const events: string[] = []
		runtime.attachEventSink((frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'import.progress'
			)
				events.push(frame.envelope.event.payload.stage)
		})
		const result = await runtime.registry.run(
			'import.file',
			{
				sourcePath: joinSource,
				folder: initial.projectDir,
				title: '旅途',
				encoding: 'utf-8',
				references: [],
				join: { projectDir: initial.projectDir, seriesId },
			},
			new AbortController().signal,
		)
		expect(result).toMatchObject({ status: 'joined' })
		expect(events).toEqual(['read', 'parse', 'build', 'copy'])
	} finally {
		await runtime.shutdown()
	}
})

/**
 * IMP-3 核对路径：取消命中 writeTxtLayout 章写循环中段时，搬开-恢复路径
 * 必须把 volumes 与 source/chapters 原样搬回——章节文本、划分与
 * reviewed:false 都跟重写前一致，没有 .previous 残骸。取消像什么都没发生。
 */
test('aborting mid-revise restores the pre-rewrite project and keeps reviewed false', async () => {
	const dir = await workspace()
	const sourcePath = join(dir, 'book.txt')
	await writeFile(sourcePath, source.repeat(30))
	const first = await importTxtProject({
		sourcePath,
		folder: dir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	if (first.status !== 'ready') throw new Error('import failed')
	const chaptersBefore = await readdir(
		join(first.projectDir, 'source/chapters'),
	)
	const textBefore = await readFile(
		join(first.projectDir, 'source/chapters', chaptersBefore[0]),
		'utf8',
	)
	const wizardBefore = await readFile(
		join(first.projectDir, '.novelive/import-wizard.json'),
		'utf8',
	)
	expect(JSON.parse(wizardBefore)).toMatchObject({ reviewed: false })
	// 换一个真的不同的划分：第一章拆成两章，writeTxtLayout 必须重写。
	const layout = {
		...first.layout,
		chapters: [
			{ title: '第一章 门', start: 0 },
			{ title: '第一章后半', start: 1 },
			...first.layout.chapters.slice(1),
		],
	}
	const controller = new AbortController()
	const writeProjectFile = Project.prototype.writeFile
	const tripwire = vi
		.spyOn(Project.prototype, 'writeFile')
		.mockImplementation(async function (this: Project, path, value) {
			// 搬开之后、重写中段取消：第一趟 loop 的第二章文本写入时 abort。
			if (
				typeof path === 'string' &&
				path.startsWith('source/chapters/') &&
				path.endsWith('.txt') &&
				!controller.signal.aborted
			)
				controller.abort()
			return writeProjectFile.call(this, path, value)
		})
	try {
		await expect(
			reviseTxtProject(
				first.projectDir,
				layout,
				first.selectedIllustrations,
				undefined,
				controller.signal,
			),
		).rejects.toMatchObject({ code: 'cancelled' })
	} finally {
		tripwire.mockRestore()
	}
	// 工程与核对状态原样保留：章节文本、wizard 状态、没有 .previous 残骸。
	expect(await readdir(join(first.projectDir, 'source/chapters'))).toEqual(
		chaptersBefore,
	)
	expect(
		await readFile(
			join(first.projectDir, 'source/chapters', chaptersBefore[0]),
			'utf8',
		),
	).toBe(textBefore)
	expect(
		JSON.parse(
			await readFile(
				join(first.projectDir, '.novelive/import-wizard.json'),
				'utf8',
			),
		),
	).toMatchObject({ reviewed: false })
	expect((await readdir(first.projectDir)).sort()).not.toContain(
		'volumes.previous',
	)
	expect(await readdir(join(first.projectDir, 'source'))).not.toContain(
		'chapters.previous',
	)
	// 取消之后工程仍然可用：未取消的 revise 照常完成并落盘 reviewed:true。
	const revised = await reviseTxtProject(
		first.projectDir,
		layout,
		first.selectedIllustrations,
	)
	expect(revised.status).toBe('ready')
	expect(
		JSON.parse(
			await readFile(
				join(first.projectDir, '.novelive/import-wizard.json'),
				'utf8',
			),
		),
	).toMatchObject({ reviewed: true })
})

/**
 * 核对已完成的工程拒绝回到向导（IMP-1 只面向未完成的核对）：resume
 * 返回类型化 import_reviewed，界面据此话术指路，而不是默默付一次
 * 全章节重写。
 */
test('resume refuses an already reviewed project with a typed error', async () => {
	const dir = await workspace()
	const sourcePath = join(dir, 'book.txt')
	await writeFile(sourcePath, source)
	const first = await importTxtProject({
		sourcePath,
		folder: dir,
		title: '旅途',
		encoding: 'utf-8',
		references: [],
	})
	if (first.status !== 'ready') throw new Error('import failed')
	// 核对完成后再恢复：必须拒绝，且章节文本不被重写。
	const revised = await reviseTxtProject(
		first.projectDir,
		first.layout,
		first.selectedIllustrations,
	)
	expect(revised.status).toBe('ready')
	const chaptersBefore = await readdir(
		join(first.projectDir, 'source/chapters'),
	)
	const resumed = await resumeImportWizard(first.projectDir)
	expect(resumed.status).toBe('error')
	if (resumed.status !== 'error') return
	expect(resumed.code).toBe('import_reviewed')
	expect(await readdir(join(first.projectDir, 'source/chapters'))).toEqual(
		chaptersBefore,
	)
})
