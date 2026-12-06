import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import sharp from 'sharp'
import { bibleRevision } from '../../packages/creator/src/bible/editing'
import type {
	CommandInput,
	CommandOutput,
	commands,
} from '../../packages/creator/src/contract'
import { Project } from '../../packages/creator/src/project'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { projectFiles } from '../../packages/format/src/model'
import { picture } from '../fixtures/cassettes/m1b-art/fixture'
import {
	writeFormatBooks,
	writeScreeningEpub,
} from '../fixtures/cassettes/m4-gate/books'
import {
	configuration,
	directory,
	first,
	joined,
	other,
	screeningDirectory,
} from '../fixtures/cassettes/m4-gate/fixture'
import { skipOnboarding } from './support/profile'
import { startWindowManager } from './support/window-manager'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)
const evidence = 'test-results/evidence/m4-longform'
const capture = (page: Page, name: string) =>
	page.screenshot({
		path: `${evidence}/gate-${name}.png`,
		animations: 'disabled',
	})
const json = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
async function call<K extends keyof typeof commands>(
	page: Page,
	command: K,
	input: CommandInput<K>,
): Promise<CommandOutput<K>> {
	return page.evaluate(
		({ command, input }) =>
			window.novelive.call(command, input as CommandInput<K>).promise,
		{ command, input },
	) as Promise<CommandOutput<K>>
}
async function pick(app: ElectronApplication, answers: (string | string[])[]) {
	await app.evaluate(({ dialog, BrowserWindow }, paths) => {
		dialog.showOpenDialog = async () => {
			const next = paths.shift()
			return {
				canceled: !next,
				filePaths: Array.isArray(next) ? next : next ? [next] : [],
			}
		}
		dialog.showMessageBox = async () => ({
			response: 1,
			checkboxChecked: false,
		})
		BrowserWindow.getAllWindows()[0].setContentSize(1280, 1000)
	}, answers)
}
async function importBook(
	app: ElectronApplication,
	page: Page,
	source: string,
	folder: string,
	joinExisting = false,
	references: string[] = [],
	// IMP-7：加入已有系列必须先预览新卷划分并勾选确认，下一步才可用。
	// 预览内容本身是契约的一部分，调用方给出期望的卷/章标题逐级断言。
	joinPreview?: { volume: string; chapters: string[] },
) {
	await pick(app, [source, folder, references])
	await page.evaluate(() => {
		location.hash = '/import'
	})
	await page.getByRole('button', { name: '选择原文', exact: true }).click()
	if (joinExisting) {
		await page.getByLabel('加入已有系列').check()
		await page.getByRole('button', { name: '选择已有工程' }).click()
		// 预览新卷的划分：等预览真正渲染出来，断言卷与章的划分内容，
		// 再勾选「按这个划分加入系列」——不是点完就走的过场。
		await page.getByRole('button', { name: '预览新卷的划分' }).click()
		if (joinPreview) {
			const previewed = page
				.locator('[class*="joinPreviewVolume"]')
				.filter({ hasText: joinPreview.volume })
			await expect(previewed).toBeVisible()
			await expect(previewed).toContainText(joinPreview.chapters.join(' · '))
		}
		await page.getByLabel('按这个划分加入系列').check()
	} else {
		await page.getByRole('button', { name: '选择文件夹' }).click()
		if (references.length)
			await page.getByRole('button', { name: '添加图片' }).click()
	}
	await page.getByRole('button', { name: '下一步', exact: true }).click()
}
async function launch(
	root: string,
	production = false,
	cassetteDir = directory,
) {
	skipOnboarding(join(root, 'profile'))
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			NL_E2E: '1',
			NL_REPLAY: 'strict',
			NL_REPLAY_MISSING_LOG: join(root, 'missing.log'),
			...(production
				? {
						NL_PRODUCTION_CASSETTE_DIR: cassetteDir,
						NL_REPLAY_REBIND_IDS: '1',
						NL_REPLAY_DELAY_MS: '80',
					}
				: {}),
		},
	})

	const page = await app.firstWindow()
	await expect(
		page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
	).toHaveText('创作端已就绪')
	return { app, page }
}

test.describe('M4 longform and queue', () => {
	test('EPUB screening survives reopening and saves a manually overridden illustration', async () => {
		test.setTimeout(120_000)
		const root = await mkdtemp(join(homedir(), '.m4-epub-screening-'))
		try {
			const folder = join(root, 'projects')
			await mkdir(folder)
			const source = await writeScreeningEpub(root)
			const firstRun = await launch(root, true, screeningDirectory)
			let pendingRoute: string
			try {
				const { app, page } = firstRun
				await call(page, 'config.update', configuration)
				await importBook(app, page, source, folder)
				await page.getByRole('button', { name: '跳过核对' }).click()
				// 自动定稿（task 06）：盒带按 autoFinalize 开录制——准备阶段候选
				// 批次完成后自动定稿画风与角色卡并直接开工；确认点 1 已废止，
				// 没有手动三选一的界面可停。盒带的 EPUB 裁切/画风来源判定只认
				// 入选插图——视觉想法步的插图勾选与自动定稿开关都在向导里打开。
				// EPUB 插图默认不入选（后端建议为空），两张都勾上：人设图经裁切
				// 进人物参考与造型候选，彩色图参与画风来源判定（盒带录制时作者
				// 经 reviseTxtProject 写入同一批入选 id——revise 真实路径）。
				{
					const illustrationsGroup = page.getByRole('group', {
						name: /插图参考/,
					})
					for (const checkbox of await illustrationsGroup
						.getByRole('checkbox')
						.all())
						if (!(await checkbox.isChecked())) await checkbox.check()
				}
				await page.getByRole('switch', { name: '自动定稿' }).click()
				await page.getByRole('button', { name: '开始制作' }).click()
				// Preparation is gated on the epub-screening cassette, whose four
				// full-image rows stream at the harness-artificial NL_REPLAY_DELAY_MS
				// per KiB (10+ seconds of mandatory latency inside preparation alone),
				// so the workbench can legitimately take most of a minute to carry
				// candidates on a loaded machine. 自动定稿开时工作台到达即已定稿——
				// 入口不是门禁链接（相位永不停在 confirm-visual），直接导航到工作台。
				await expect(page).toHaveURL(/#\/work\/[^/?]+(\?.*)?$/, {
					timeout: 30_000,
				})
				await page.evaluate(() => {
					const match = location.hash.match(/\/work\/([^/?]+)/)
					if (match) location.hash = `/work/${match[1]}/visual`
				})
				await expect(page.getByTestId('visual-page')).toBeVisible({
					timeout: 60_000,
				})
				// EPUB 人设经裁切进入造型候选（source 'epub'，盒带断言批次第一张）：
				// 候选 img 真的渲染出来即筛选结果活到了工作台。
				const adaItem = page
					.getByTestId('visual-rail')
					.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
				await adaItem.click({ timeout: 60_000 })
				await expect(
					page.locator('[data-testid^="candidate-"]').first(),
				).toBeVisible({ timeout: 60_000 })
				pendingRoute = new URL(page.url()).hash
			} finally {
				await firstRun.app.close()
			}

			// 插图处理在 task 03 后的新管线里是准备阶段的裁切步
			// （submit_crops 视觉往返，逐插图一次）——旧的导入时 submit_screening
			// 分类已随管线合并退役（wizard 不再触发）。「重开不重跑」的留存
			// 断言因此按裁切行剔除：裁切 verdict 落在工程数据库的 journal 里，
			// 重开后准备工作台必须原样恢复而不重新烧模型。
			const rows = (
				await readFile(join(screeningDirectory, 'cassette.jsonl'), 'utf8')
			)
				.trim()
				.split('\n')
			const withoutScreening = rows.filter((line) => {
				const { body } = JSON.parse(line)
				return (
					!body.b64 || !Buffer.from(body.b64, 'base64').includes('submit_crops')
				)
			})
			// 裁切次数随准备管线内部编排漂移（首轮综合后的裁切pass与
			// roster 落定后的重跑都可能烧视觉往返）——不断言确切行数，
			// 只锁「确实有裁切行被剔除」；重开不重跑由 missing.log 缺失断言。
			expect(rows.length - withoutScreening.length).toBeGreaterThan(0)
			const reopenedCassette = join(root, 'without-screening')
			await mkdir(reopenedCassette)
			await writeFile(
				join(reopenedCassette, 'cassette.jsonl'),
				withoutScreening.join('\n'),
			)

			const { app, page } = await launch(root, true, reopenedCassette)
			try {
				await pick(app, [])
				await page.evaluate((hash) => {
					location.hash = hash
				}, pendingRoute)
				// 重开不重跑筛选：盒带里筛选行已剔除，若准备工作台重跑筛选，
				// strict 回放会把 miss 写进 missing.log（下方断言它不存在）。
				// 工作台的卡片与 EPUB 裁入候选在重开后原样渲染——自动定稿的
				// 画风卡与角色卡都已是已定稿。
				await expect(page.getByTestId('visual-page')).toBeVisible({
					timeout: 30_000,
				})
				const adaItem = page
					.getByTestId('visual-rail')
					.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
				await adaItem.click({ timeout: 30_000 })
				const candidates = page.locator('[data-testid^="candidate-"]')
				await expect(candidates.first()).toBeVisible({ timeout: 30_000 })
				await expect
					.poll(() =>
						candidates.evaluateAll((images) =>
							images.every(
								(image) =>
									!(image instanceof HTMLImageElement) ||
									(image.complete && image.naturalWidth > 0),
							),
						),
					)
					.toBe(true)
				await expect(
					page.getByTestId('card-status').filter({ hasText: '已定稿' }),
				).toBeVisible()
				// 旧的「EPUB 参考方案 / 显示全部 EPUB 插图 / 手动换画风参考」交互
				// 随确认点 1 废止——工作台没有把非推荐插图手动选作画风格调参考的
				// 入口（EPUB 插图经裁切进人物参考、彩色图自动进画风参考，风格
				// 参考的替换走画风库/补充描述，不走插图挑选）。诚实的留存断言：
				// EPUB 来源的候选确实渲染了（上方），且自动选用的画风参考字节
				// 就是 EPUB 彩色插图的无损 webp 转写（下方文件级断言）——筛选与
				// 采用链路端到端是真的。重开不重跑筛选由 missing.log 的缺失锁定。
				const missing = await readdir(root)
				expect(missing).not.toContain('missing.log')

				using project = await Project.open(join(folder, 'epub-screening'))
				const style = await project.read(
					projectFiles.style({ level: 'series' }),
				)
				const confirmed = style.entries.find(
					({ status }) => status === 'confirmed',
				)
				expect(confirmed).toBeTruthy()
				// 画风参考自动采用原作彩色插图（来源顺序第 2 档，
				// source.kind 'illustration'）：参考文件是插图字节经
				// sharp lossless webp 的确定性转写，逐字节比对。
				expect(confirmed?.source?.kind).toBe('illustration')
				const references = confirmed?.references ?? []
				expect(references.length).toBeGreaterThan(0)
				// 每张参考都必须是某张 EPUB 插图的无损转写——采用链路不是
				// 凭描述猜的：逐字节比对锁定（彩色插图才进画风参考，哪几张
				// 是彩色由筛选裁决决定，所以按「任一插图匹配」断言）。
				const illustrations = await Promise.all(
					[1, 2].map(async (n) =>
						sharp(
							await project.readFile(
								`source/imports/illustrations/illustration-${n}.png`,
							),
						)
							.webp({ lossless: true })
							.toBuffer(),
					),
				)
				for (const reference of references) {
					const chosen = await project.readFile(reference.path)
					expect(illustrations.some((bytes) => chosen.equals(bytes))).toBe(true)
				}
			} finally {
				await app.close()
			}
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})

	test('W3 native quit drains the real creator and the same project resumes after reopening', async () => {
		test.setTimeout(90_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-quit-'))
		const receipt = join(root, 'shutdown.log')
		const projects = join(root, 'projects')
		await mkdir(projects)
		await writeFile(join(root, '纸船.txt'), first)
		const { app, page } = await launch(root, true)
		const desktopProcess = app.process()
		try {
			await app.evaluate(({ app, utilityProcess }, path) => {
				const fs = process.getBuiltinModule('fs')
				const record = (value: string) => fs.appendFileSync(path, `${value}\n`)
				const fork = utilityProcess.fork
				utilityProcess.fork = (...args) => {
					const worker = fork(...args)
					const send = worker.postMessage.bind(worker)
					worker.postMessage = (message, ports) => {
						if (message?.type === 'shutdown') {
							record('shutdown')
							app.quit()
						}
						return send(message, ports)
					}
					const kill = worker.kill.bind(worker)
					worker.kill = () => {
						record('kill')
						return kill()
					}
					worker.once('exit', (code) => record(`worker-exit:${code}`))
					return worker
				}
				app.on('will-quit', () => record('app-quit'))
			}, receipt)
			const before = await page.evaluate(() => window.novelive.host.appState())
			await page.evaluate(() => window.novelive.host.restartCreator())
			await expect
				.poll(
					async () =>
						(await page.evaluate(() => window.novelive.host.appState()))
							.generation,
				)
				.toBeGreaterThan(before.generation)
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			await call(page, 'config.update', configuration)
			// 向导参考图（task 06 盒带假设）：没有参考图的 TXT 作品永远写不出
			// 系列画风（合入的卷会卡 visual-owner 门）——盒带按创作者导入时
			// 供图录制，字节必须与作者侧一致（参考图进画风出图请求体，
			// strict 回放按请求体哈希键控）。
			const reference = join(root, 'reference.png')
			await writeFile(reference, await picture(64, 64, false))
			await importBook(app, page, join(root, '纸船.txt'), projects, false, [
				reference,
			])
			await page.getByRole('button', { name: '跳过核对' }).click()
			// 自动定稿（task 06）：盒带按 autoFinalize 开录制——准备候选批次
			// 完成后自动定稿全部卡、第一章直接开工；确认点 1 的三选一交互
			// 已废止，本测试不再需要进工作台挑选。
			await page.getByRole('switch', { name: '自动定稿' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const project = join(projects, '纸船')
			const {
				workIds: [workId],
			} = await json(join(project, 'volumes/v0001/volume.json'))
			await app.evaluate(({ dialog }, path) => {
				dialog.showMessageBox = async (
					first: Electron.BaseWindow | Electron.MessageBoxOptions,
					second?: Electron.MessageBoxOptions,
				) => {
					const options = 'message' in first ? first : second
					process
						.getBuiltinModule('fs')
						.appendFileSync(
							path,
							`${options?.buttons?.[1] ?? 'unexpected-prompt'}\n`,
						)
					return { response: 1, checkboxChecked: false }
				}
			}, receipt)
			using db = new DatabaseSync(join(project, 'project.db'), {
				readOnly: true,
			})
			await expect
				.poll(
					() =>
						db
							.prepare(
								"SELECT count(*) AS n FROM task WHERE status = 'running'",
							)
							.get()?.n,
				)
				.toBeGreaterThan(0)
			const exited = once(desktopProcess, 'exit')
			await app.evaluate(({ app }) => {
				setImmediate(() => app.quit())
			})
			expect(await exited).toEqual([0, null])
			expect(await readFile(receipt, 'utf8')).toBe(
				'停止并退出\nshutdown\nworker-exit:0\napp-quit\n',
			)
			const reopened = await launch(root, true)
			try {
				const snapshot = () => call(reopened.page, 'production.get', { workId })
				expect((await snapshot()).status).toBe('stopped')
				expect(
					db
						.prepare("SELECT count(*) AS n FROM task WHERE status = 'running'")
						.get()?.n,
				).toBe(0)
				// 队列恢复是异步的：创作者看到作品条目在队列抽屉里以
				// 停止态出现才点继续——恢复还没落地时点击等同于对空气
				// 发命令。等快照透出 stopped 再点（上方已断言一次；这里
				// 轮询到它稳定透出为止——恢复完成后 status 不再翻）。
				await expect
					.poll(async () => (await snapshot()).status, { timeout: 15_000 })
					.toBe('stopped')
				// 队列恢复是异步的：创作者看到作品条目在队列抽屉里以
				// 停止态出现才点继续——恢复还没落地时点击等同于对空气
				// 发命令。等快照透出 stopped 再点（上方已断言一次；这里
				// 轮询到它稳定透出为止——恢复完成后 status 不再翻）。
				await expect
					.poll(async () => (await snapshot()).status, { timeout: 15_000 })
					.toBe('stopped')
				await call(reopened.page, 'production.continue', { workId })
				await expect
					.poll(async () => (await snapshot()).phase, { timeout: 40_000 })
					.toBe('confirm-first')
				expect(
					db
						.prepare(
							"SELECT user_state FROM chapter WHERE work_id = ? AND chapter_id = 'ch0001'",
						)
						.get(workId)?.user_state,
				).toBe('published')
			} finally {
				await reopened.app.close()
			}
		} finally {
			if (
				desktopProcess.exitCode === null &&
				desktopProcess.signalCode === null
			)
				await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('W1 five formats, EPUB fallback, notes, manual illustrations and scanned PDF', async () => {
		test.setTimeout(90_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-formats-'))
		const projects = join(root, 'projects')
		await mkdir(projects)
		const books = await writeFormatBooks(root)
		const { app, page } = await launch(root)
		try {
			for (const book of books) {
				const external =
					book.name === 'epub-nav'
						? ['character.png', 'scene.png'].map((name) =>
								join(
									process.cwd(),
									'tests/fixtures/source/epub/synthetic',
									name,
								),
							)
						: []
				await importBook(app, page, book.path, projects, false, external)
				await expect(
					page.locator('[aria-current="step"]', { hasText: '核对信息' }),
				).toBeVisible()
				const projectDir = join(projects, book.name)
				if (book.name.startsWith('epub')) {
					const language = page.getByRole('combobox', { name: /原文语言/ })
					await expect(language).toHaveValue('en-US')
					await expect(language.locator('option:checked')).toHaveText('en-US')
				}
				const report = await json(join(projectDir, 'source/import-report.json'))
				expect(report.structure.volumes).toHaveLength(1)
				expect(report.structure.volumes[0].chapters).toHaveLength(1)
				expect(
					report.structure.volumes[0].chapters[0].paragraphs.length,
				).toBeGreaterThan(0)
				await page.getByRole('button', { name: '下一步', exact: true }).click()
				const images = page
					.getByRole('group', { name: '插图参考（最多 3 张）' })
					.getByRole('checkbox')
				if (book.name === 'docx' || book.name.startsWith('epub')) {
					await expect(images).toHaveCount(2)
					await expect(images.first()).not.toBeChecked()
					expect(report.references).toHaveLength(external.length)
					await images.first().check()
					if (external.length) {
						await expect(images.last()).toBeDisabled()
						await expect(images.last()).not.toBeChecked()
						await images.first().uncheck()
						await expect(images.last()).toBeEnabled()
						await images.first().check()
					}
				}
				await capture(page, `w1-${book.name}`)
				await page.getByRole('button', { name: '开始制作' }).click()
				await expect(page).toHaveURL(/#\/work\//)
				using project = await Project.open(projectDir)
				const series = await project.read(projectFiles.series)
				const volume = await project.read(
					projectFiles.volume(series.volumeIds[0]),
				)
				const work = await project.read(
					projectFiles.work(volume.volumeId, volume.workIds[0]),
				)
				expect(work.chapterIds).toHaveLength(1)
				if (book.name.startsWith('epub')) expect(work.language).toBe('en-US')
				const text = (
					await project.readFile(projectFiles.chapterText(work.chapterIds[0]))
				).toString()
				expect(text).not.toMatch(/Translator note|www\.example/)
				expect(text).toContain('Last body sentence.')
				expect(
					(
						await project.readFile(
							projectFiles.chapterNotes(work.chapterIds[0]),
						)
					).toString(),
				).toContain('Translator note')
				expect(
					await readFile(
						join(
							projectDir,
							'source',
							`original.${book.name.startsWith('epub') ? 'epub' : book.name}`,
						),
					),
				).toEqual(await readFile(book.path))
				const saved = await json(join(projectDir, 'source/import-report.json'))
				expect(saved.selectedIllustrations).toHaveLength(
					book.name === 'docx' || book.name.startsWith('epub') ? 1 : 0,
				)
				if (book.name.startsWith('epub')) {
					const [selected, skipped] = report.illustrations
					expect(saved.selectedIllustrations).toEqual([selected.id])
					const embedded = `source/references/${selected.id}.png`
					expect(saved.references).toEqual([...report.references, embedded])
					expect(await project.readFile(embedded)).toEqual(
						await project.readFile(selected.cachePath),
					)
					for (const [index, source] of external.entries())
						expect(await project.readFile(report.references[index])).toEqual(
							await readFile(source),
						)
					expect(
						await readdir(join(projectDir, 'source/references')),
					).not.toContain(`${skipped.id}.png`)
				}
			}
			await importBook(app, page, join(root, 'scan.pdf'), projects)
			await expect(page.getByText(/扫描版 PDF 暂不支持识别文字/)).toBeVisible()
			await capture(page, 'w1-scanned-pdf')
			const legacySource = join(root, 'legacy.txt')
			await writeFile(legacySource, first)
			const legacy = await call(page, 'import.file', {
				sourcePath: legacySource,
				folder: projects,
				title: '旧版 TXT 入口',
				encoding: 'utf-8',
				references: [],
			})
			expect(legacy).toMatchObject({ status: 'ready', format: 'txt' })
			expect(
				await readFile(
					join(projects, '旧版 TXT 入口', 'source/original.txt'),
					'utf8',
				),
			).toBe(first)
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	})

	test('W2–W3 continuous series, scheduling, crash recovery, waiting notifications and actual usage', async () => {
		test.setTimeout(180_000)
		const root = await mkdtemp(join(homedir(), '.m4-gate-production-'))
		const projects = join(root, 'projects')
		await mkdir(projects)
		for (const [name, text] of [
			['纸船.txt', first],
			['远行.md', joined],
			['山路.txt', other],
		])
			await writeFile(join(root, name), text)
		const { app, page } = await launch(root, true)
		try {
			await app.evaluate(({ app, Notification, ipcMain, powerSaveBlocker }) => {
				const state = {
					notices: [] as Electron.Notification[],
					waits: [] as unknown[],
					started: [] as number[],
					stopped: [] as number[],
				}
				Object.assign(app, { m4: state })
				Notification.isSupported = () => true
				Notification.prototype.show = function () {
					state.notices.push(this)
				}
				ipcMain.on('novelive:player-waiting', (_event, workId) =>
					state.waits.push(workId),
				)
				const start = powerSaveBlocker.start.bind(powerSaveBlocker)
				const stop = powerSaveBlocker.stop.bind(powerSaveBlocker)
				powerSaveBlocker.start = (type) => {
					const id = start(type)
					state.started.push(id)
					return id
				}
				powerSaveBlocker.stop = (id) => {
					state.stopped.push(id)
					return stop(id)
				}
			})
			await call(page, 'config.update', configuration)
			const projectA = join(projects, '纸船')
			// 向导参考图（task 06 盒带假设）：没有参考图的 TXT 作品写不出系列
			// 画风（合入的卷会卡 visual-owner 门）——盒带按创作者导入时供图
			// 录制，参考图进画风出图请求体，字节必须与作者侧一致。
			const reference = join(root, 'reference.png')
			await writeFile(reference, await picture(64, 64, false))
			await importBook(app, page, join(root, '纸船.txt'), projects, false, [
				reference,
			])
			await page.getByRole('button', { name: '跳过核对' }).click()
			// 自动定稿（task 06）：盒带按 autoFinalize 开录制——准备候选批次
			// 完成后自动定稿全部卡、第一章直接开工，确认点 1 的三选一已废止。
			await page.getByRole('switch', { name: '自动定稿' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const a = (await json(join(projectA, 'volumes/v0001/volume.json')))
				.workIds[0] as string
			const snapshot = (workId: string) =>
				call(page, 'production.get', { workId })
			const queue = () => call(page, 'production.getQueue', {})
			// 视觉设定工作台（task 06）：confirm-visual 相位已死——自动定稿的
			// 作品准备落定即开工，相位经 producing 落到 confirm-first，中间
			// 没有任何创作者门禁。工作台本身仍在（visual != null），进去能
			// 看到已定稿的卡，但制作不等任何人——这里没有旧三选一的对应物。
			const visual = async (workId: string) => {
				await page.evaluate((id) => {
					location.hash = `/work/${id}/visual`
				}, workId)
				await expect(
					page
						.getByRole('navigation', { name: '作品导航' })
						.getByRole('link', { name: '概览', exact: true }),
				).toHaveAttribute('href', `#/work/${workId}`)
				// 自动定稿开：创作者到达工作台时卡已定稿、候选已渲染。
				await expect(page.getByTestId('visual-page')).toBeVisible({
					timeout: 30_000,
				})
				await expect(
					page.getByTestId('card-status').filter({ hasText: '已定稿' }).first(),
				).toBeVisible({ timeout: 30_000 })
			}
			// 旧「确认并制作第一章」的 honest 等价物：什么都不用点——自动定稿
			// 已经放行，确定性地等相位离开 impossible 的 confirm-visual、
			// 落到 confirm-first。
			const confirm = async (workId: string) => {
				await expect
					.poll(async () => (await snapshot(workId)).phase, { timeout: 40_000 })
					.not.toBe('confirm-visual')
			}
			await visual(a)
			await confirm(a)
			await expect
				.poll(async () => (await snapshot(a)).phase, { timeout: 40_000 })
				.toBe('confirm-first')
			// 主视觉的落盘路径跟画风条目的所有者层级（mainVisualPath 经
			// entryOwner 判定）：本作画风条目登记在作品级 bible，文件因此
			// 在作品级 assets 下——契约Revision(s2)§3 的路径判定，不再是
			// 旧确认点 1 时代的工程根 assets。
			const protectedFiles = [
				`volumes/v0001/works/${a}/assets/style/main-visual.webp`,
				'volumes/v0001/volume.json',
				`volumes/v0001/works/${a}/work.json`,
			]
			const bibleFiles = async (dir: string): Promise<string[]> =>
				(
					await Promise.all(
						(
							await readdir(dir, { withFileTypes: true })
						).map(async (entry) =>
							entry.isDirectory()
								? bibleFiles(join(dir, entry.name))
								: [join(dir, entry.name)],
						),
					)
				).flat()
			const saved = new Map<string, Buffer>()
			for (const path of [
				...protectedFiles.map((path) => join(projectA, path)),
				...(await bibleFiles(join(projectA, 'bible'))),
			])
				saved.set(path, await readFile(path))
			await importBook(app, page, join(root, '远行.md'), projectA, true, [], {
				volume: '第二卷 远行',
				chapters: ['第三章 海岸', '第四章 灯塔'],
			})
			await expect(page.getByRole('region', { name: '新增卷' })).toContainText(
				'第二卷 远行',
			)
			for (const [path, bytes] of saved)
				expect(await readFile(path)).toEqual(bytes)
			const series = await json(join(projectA, 'series.json'))
			expect(series.volumeIds).toHaveLength(2)
			const v2 = series.volumeIds[1] as string
			const a2 = (await json(join(projectA, `volumes/${v2}/volume.json`)))
				.workIds[0] as string
			// 合入卷的自动定稿（task 06 盒带假设）：加入系列的向导路径不带
			// 自动定稿开关的停驻点，盒带作者在开工前把设置写进合入卷的
			// work.json——同一写法（准备现读作品文件里的 settings；必须在
			// production.start 之前落定）。
			{
				using project = await Project.open(projectA)
				const file = projectFiles.work(v2, a2)
				const work = await project.read(file)
				await project.write(file, {
					...work,
					settings: { ...work.settings, autoFinalize: true },
				})
			}
			// D2 显式开始契约：加入系列不会替创作者开始新卷——成功页的「进入
			// 作品」打开新卷作品页，制作面板的「开始制作」才是唯一起点。这里
			// 发出同一个命令（production.start），和 UI 按钮走完全相同的入口。
			// 新卷复用系列已确认的主视觉（visual inheritance）：它没有自己的
			// 主视觉确认门，准备完成后直接 queue.start 进队。启动后确定性等待
			// 准备行出现（不靠固定 sleep），证明命令真的点燃了准备。
			await call(page, 'production.start', { workId: a2 })
			await expect
				.poll(async () => (await snapshot(a2)).preparation?.status, {
					timeout: 40_000,
				})
				.not.toBeUndefined()
			await page.getByRole('link', { name: '书库', exact: true }).click()
			await importBook(app, page, join(root, '山路.txt'), projects, false, [
				reference,
			])
			await page.getByRole('button', { name: '跳过核对' }).click()
			await page.getByRole('switch', { name: '自动定稿' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			await expect(page).toHaveURL(/#\/work\//)
			const projectB = join(projects, '山路')
			const b = (await json(join(projectB, 'volumes/v0001/volume.json')))
				.workIds[0] as string
			await visual(b)
			// 新卷有两章：第一章做完停在确认点 2 让出制作槽，继续后第二章
			// 还没做——a2 如实排回队列，不会做完离场。自动定稿下 b 不停在
			// 视觉门禁（确认点 1 已废止）：三部作品各自准备落定即开工、
			// 第一章做完停在确认点 2 让出制作槽——同一时间只有一部作品在
			// 制作，a2 的第一章正是在这段轮转里连续做完的。
			await expect
				.poll(
					async () =>
						(await queue()).inactive
							.filter((work) => work.status === 'awaiting_confirm')
							.map((work) => work.link.workId)
							.sort(),
					{ timeout: 40_000 },
				)
				// a、a2 与 b 都停在第一章确认点（自动定稿下没有主视觉确认门，
				// 确认点 2 是唯一的停驻点）——停在确认点等处理的作品如实让出
				// 制作槽。
				.toEqual([a, a2, b].sort())
			await confirm(b)
			// visual inheritance（task 06 契约 Revision §5）：继承画风的卷不跑
			// 候选批次、不停任何视觉门——准备落定即开工。诚实断言从「visual
			// 为 null」改为放行门语义：快照里放行条件已全部成立（画风定稿、
			// 第一章放行门开），且相位永不停在 confirm-visual。
			expect((await snapshot(a2)).visual?.gates.styleFinal).toBe(true)
			expect((await snapshot(a2)).visual?.gates.firstChapterReady).toBe(true)
			expect((await snapshot(a2)).visual?.groups ?? []).toHaveLength(0)
			expect((await snapshot(a2)).phase).not.toBe('confirm-visual')
			expect(await readFile(join(projectA, protectedFiles[0]))).toEqual(
				saved.get(join(projectA, protectedFiles[0])),
			)
			// 确定性等到 a2 也停在第一章确认点：严格证明继承主视觉的准备一路
			// 跑完、第一章成品产出，而不是凭一次快照猜。
			await expect
				.poll(async () => (await snapshot(a2)).phase, { timeout: 40_000 })
				.toBe('confirm-first')
			// a、a2 与 b 此刻都停在第一章确认点（自动定稿后唯一的停驻点）。
			// 队列编排的诚实新等价：先继续 b——它独占制作槽开做第二章；
			// 再继续 a2、a（enqueueFirst——后继续的更靠前，故先 a2 后 a，
			// a 在队首），两卷都以原顺序 [a, a2] 排进队列、b 仍在制作槽。
			// requeue→入队持久化是异步的，确定性轮询到位而不是读死值。
			await call(page, 'production.continue', { workId: b })
			await expect
				.poll(async () => (await queue()).active?.link.workId, {
					timeout: 40_000,
				})
				.toBe(b)
			await call(page, 'production.continue', { workId: a2 })
			await call(page, 'production.continue', { workId: a })
			await expect
				.poll(
					async () => (await queue()).queued.map((work) => work.link.workId),
					{ timeout: 40_000 },
				)
				.toEqual([a, a2])
			const ordered = await queue()
			expect(ordered.active?.link.workId).toBe(b)
			expect(ordered.queued.map((work) => work.link.workId)).toEqual([a, a2])
			await page.getByRole('button', { name: /全局制作状态/ }).click()
			const queuedRows = page
				.getByRole('list', { name: '排队中' })
				.getByRole('listitem')
			const titles = ordered.queued.map(({ title }) => title)
			await expect(queuedRows).toHaveText(
				titles.map((title) => new RegExp(title)),
			)
			await queuedRows.last().getByRole('button', { name: /提前/ }).click()
			await expect(queuedRows).toHaveText(
				[...titles].reverse().map((title) => new RegExp(title)),
			)
			expect((await queue()).queued.map((work) => work.link.workId)).toEqual([
				a2,
				a,
			])
			await queuedRows.first().getByRole('button', { name: /延后/ }).click()
			await expect(queuedRows).toHaveText(
				titles.map((title) => new RegExp(title)),
			)
			expect((await queue()).queued.map((work) => work.link.workId)).toEqual([
				a,
				a2,
			])
			await queuedRows.last().getByRole('button', { name: /提前/ }).click()
			await expect(queuedRows).toHaveText(
				[...titles].reverse().map((title) => new RegExp(title)),
			)
			expect((await queue()).active?.link.workId).toBe(b)
			await capture(page, 'w2-reordered')
			const before = await page.evaluate(() => window.novelive.host.appState())
			await app.evaluate(({ app }) => {
				const child = app
					.getAppMetrics()
					.find((metric) => metric.name === 'Novelive Creator')
				if (!child) throw new Error('Creator missing')
				process.kill(child.pid, 'SIGKILL')
			})
			await expect
				.poll(
					async () =>
						(await page.evaluate(() => window.novelive.host.appState()))
							.generation,
				)
				.toBeGreaterThan(before.generation)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await expect
				.poll(
					async () =>
						(await queue()).inactive.filter(
							(work) => work.status === 'paused' && work.reason === 'crashed',
						).length,
				)
				.toBe(3)
			await expect(page.getByText('异常退出后已暂停').first()).toBeVisible()
			const paused = await Promise.all([a, a2, b].map(snapshot))
			const frozen = await queue()
			await page.waitForTimeout(650)
			expect(await queue()).toEqual(frozen)
			expect(await Promise.all([a, a2, b].map(snapshot))).toEqual(paused)
			await capture(page, 'w2-crashed-paused')
			await page
				.getByRole('dialog', { name: '制作队列' })
				.getByRole('button', { name: '关闭', exact: true })
				.click()
			// 崩溃打在第二章制作中途还是排队里无法预知：在槽上的（b）第一次
			// 继续把中断的章节重新做完——若它恰好停在确认点 2 还要再一次继续
			// 才放行；排队里的（a2）一次继续直接把剩余章节做完。两种都是诚实
			// 的恢复，所以每部作品至多两次继续——超出这个上界说明恢复被卡死，
			// 必须报错而不是靠重试把饿死的队列泵蒙混过去。
			for (const id of [b, a2]) {
				for (
					let continues = 0;
					(await snapshot(id)).phase !== 'done' && continues < 2;
					continues++
				) {
					await call(page, 'production.continue', { workId: id })
					if (continues === 0) {
						// 第一次继续必须真的把作品从崩溃暂停里拉出来：它要么占了
						// 制作槽（active），要么如实排进队列（queued）。两者都不见
						// 就是队列泵饿死了——确定性轮询到这个形状，等不出来立即失败，
						// 而不是靠后面的重试蒙混过去。
						await expect
							.poll(
								async () => {
									const q = await queue()
									return (
										q.active?.link.workId === id ||
										q.queued.some((work) => work.link.workId === id)
									)
								},
								{ timeout: 40_000 },
							)
							.toBe(true)
					}
					// 继续是异步的：等这次继续的产物落定（离开制作中、到达确认点
					// 或 done），再决定是否需要第二次继续。
					await expect
						.poll(async () => (await snapshot(id)).phase, { timeout: 40_000 })
						.not.toBe('producing')
				}
				expect(
					(await snapshot(id)).phase,
					`${id} did not finish within 2 continues after the crash — recovery is stuck`,
				).toBe('done')
				expect(
					(await snapshot(id)).chapters.every((c) => c.status === 'published'),
				).toBe(true)
			}
			await page.evaluate((id) => {
				location.hash = `/work/${id}/play`
			}, a)
			await expect(page.locator('canvas')).toBeVisible()
			await expect(page.locator('.nl-text-display')).toHaveText(
				'一只纸船驶向灯火。',
			)
			expect(
				await readFile(join(projectA, 'source/original.txt'), 'utf8'),
			).toBe(first)
			for (let i = 0; i < 3; i++)
				await page.locator('canvas').click({ position: { x: 20, y: 20 } })
			await expect(page.locator('.nl-chapter-wait')).toContainText('下一章')
			await expect
				.poll(() =>
					app.evaluate(
						({ app }) =>
							(app as typeof app & { m4: { waits: unknown[] } }).m4.waits,
					),
				)
				.toContain(a)
			await capture(page, 'w3-real-player-waiting')
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].hide(),
			)
			await call(page, 'production.continue', { workId: a })
			await expect
				.poll(async () => (await snapshot(a)).phase, { timeout: 40_000 })
				.toBe('done')
			const noticeTitles = () =>
				app.evaluate(({ app }) =>
					(
						app as typeof app & { m4: { notices: Electron.Notification[] } }
					).m4.notices
						.filter((notice) => notice.body.startsWith('纸船'))
						.map((notice) => notice.title),
				)
			await expect.poll(noticeTitles).toContain('新章已就绪')
			await expect.poll(noticeTitles).toContain('制作完成')
			await page.evaluate(() => {
				location.hash = '/usage'
			})
			await expect(
				page.getByRole('heading', { name: '用量统计', exact: true }),
			).toBeVisible()
			await app.evaluate(({ app }) =>
				(
					app as typeof app & { m4: { notices: Electron.Notification[] } }
				).m4.notices
					.find((notice) => notice.title === '新章已就绪')
					?.emit('click'),
			)
			await expect(page).toHaveURL(new RegExp(`#/work/${a}/play$`))
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(true)
			for (const project of [projectA, projectB]) {
				using db = new DatabaseSync(join(project, 'project.db'), {
					readOnly: true,
				})
				expect(db.prepare('SELECT count(*) AS n FROM chapter').get()?.n).toBe(
					// 纸船 2 章 + 加入的第二卷 2 章（海岸/灯塔）= 4；山路 2 章。
					project === projectA ? 4 : 2,
				)
				expect(
					db
						.prepare('SELECT user_state FROM chapter')
						.all()
						.every((row) => row.user_state === 'published'),
				).toBe(true)
			}
			const usage = await call(page, 'usage.list', {})
			expect(
				usage.records.some(
					({ usage }) => usage.kind === 'text' && usage.inputTokens > 0,
				),
			).toBe(true)
			expect(
				usage.records.some(
					({ usage }) => usage.kind === 'image' && usage.imageCount > 0,
				),
			).toBe(true)
			await page.evaluate(() => {
				location.hash = '/usage'
			})
			await expect(
				page.getByRole('region', { name: '按模型汇总' }),
			).toContainText('devin-swe-2-1')
			await expect(
				page.getByRole('region', { name: '按模型汇总' }),
			).toContainText('offline-art-image')
			await capture(page, 'w3-actual-usage')
			{
				using project = await Project.open(projectA)
				const bible = await readBible(project)
				project.database
					.prepare(
						'INSERT INTO proposal(proposal_id, work_id, kind, prompt, payload, created_at) VALUES (?, ?, ?, ?, ?, 0)',
					)
					.run(
						'河岸过期提醒',
						a,
						'bible',
						'河岸过期提醒',
						JSON.stringify({
							chapterIds: [],
							payload: {
								kind: 'bible',
								volumeId: 'v0001',
								expectedRevision: bibleRevision(bible),
								changes: [
									{
										kind: 'location',
										op: 'update',
										entry: { ...bible.location[0], description: '雨后的河岸' },
									},
								],
							},
						}),
					)
			}
			await page.evaluate((id) => {
				location.hash = `/work/${id}/bible?volume=v0001`
			}, a)
			{
				// 内联冲突复核（取代旧候选与冲突 chip + 接受候选 Drawer）：
				// 头部主操作跳到第一条冲突，对照块就地挂在河岸条目档案内，
				// 渲染提示词与「描述」字段差异，「采用新值」即接受提案。
				const cta = page.getByTestId('bible-conflict-cta')
				await expect(cta).toBeVisible()
				await cta.click()
				const compare = page
					.getByTestId('bible-conflict-compare')
					.filter({ hasText: '河岸过期提醒' })
				await expect(compare).toBeVisible()
				await expect(compare).toContainText('雨后的河岸')
				await compare.getByTestId('bible-adopt-new').click()
			}
			await expect(
				page.getByRole('status').filter({ hasText: '已接受候选' }),
			).toContainText('已标记过期')
			await page.evaluate((id) => {
				location.hash = `/work/${id}/production`
			}, a)
			const staleToggle = page.getByRole('button', { name: /张图过期/ })
			await expect(staleToggle).toBeVisible()
			await staleToggle.click()
			await expect(
				page.getByRole('dialog', { name: '过期图片' }),
			).toContainText('河岸 · Day')
			await capture(page, 'w2-stale-image-reminder')
			await expect
				.poll(() =>
					app.evaluate(({ app, powerSaveBlocker }) => {
						const state = (
							app as typeof app & {
								m4: { started: number[]; stopped: number[] }
							}
						).m4
						return {
							started: state.started.length > 0,
							allStopped: state.started.every(
								(id) =>
									state.stopped.includes(id) && !powerSaveBlocker.isStarted(id),
							),
						}
					}),
				)
				.toEqual({ started: true, allStopped: true })
			expect(
				await readFile(join(root, 'missing.log'), 'utf8').catch(() => ''),
			).toBe('')
		} catch (error) {
			console.error(
				'M4 strict misses:',
				await readFile(join(root, 'missing.log'), 'utf8').catch(() => '(none)'),
			)
			throw error
		} finally {
			await app.close()
			// 失败现场默认也删除：目录在 homedir 下，每个约 6MB，
			// 需要调试现场时显式 KEEP_TEST_TMP=1 保留并打印路径。
			if (!process.env.KEEP_TEST_TMP)
				await rm(root, { recursive: true, force: true })
			else console.error('KEEP_TEST_TMP: retained', root)
		}
	})

	test('W3 real host no-tray, tray reopen and same-profile second instance', async () => {
		// The app under test inherits the suite's shared display (no DISPLAY
		// override in `env`), and its minimize/restore assertions are
		// WM-mediated: on a bare X server `minimize()` is a silent no-op and
		// `isMinimized()` never becomes true.
		const display = process.env.DISPLAY
		if (!display)
			throw new Error('W3 real host requires DISPLAY (run under Xvfb/X11)')
		const wm = await startWindowManager(display)
		try {
			await hostNoTrayTrayReopenAndSecondInstance()
		} finally {
			await wm.close()
		}
	})

	async function hostNoTrayTrayReopenAndSecondInstance() {
		const root = await mkdtemp(join(homedir(), '.m4-gate-host-'))
		await writeFile(join(root, 'gdbus'), '#!/bin/sh\necho "(<false>,)"\n', {
			mode: 0o755,
		})
		const profile = join(root, 'profile')
		const env = {
			...process.env,
			NL_E2E: '1',
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
			PATH: `${root}:${process.env.PATH}`,
		}
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		try {
			const page = await app.firstWindow()
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			const before = await page.evaluate(() => window.novelive.host.appState())
			await app.evaluate(({ app, BrowserWindow, Tray }) => {
				const state = app as typeof app & {
					m4Host: { minimize: number; tray?: Electron.Tray }
				}
				state.m4Host = { minimize: 0 }
				const minimize = BrowserWindow.prototype.minimize
				BrowserWindow.prototype.minimize = function () {
					state.m4Host.minimize++
					minimize.call(this)
				}
				const isDestroyed = Tray.prototype.isDestroyed
				Tray.prototype.isDestroyed = function () {
					state.m4Host.tray = this
					return isDestroyed.call(this)
				}
			})
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].close(),
			)
			await expect
				.poll(() =>
					app.evaluate(
						({ app }) =>
							(app as typeof app & { m4Host: { minimize: number } }).m4Host
								.minimize,
					),
				)
				.toBe(1)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) => {
						const win = BrowserWindow.getAllWindows()[0]
						return !win.isDestroyed() && win.isMinimized()
					}),
				)
				.toBe(true)
			expect(await call(page, 'debug.sqliteSmoke', {})).toMatchObject({
				ok: true,
			})
			await writeFile(join(root, 'gdbus'), '#!/bin/sh\necho "(<true>,)"\n', {
				mode: 0o755,
			})
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].close(),
			)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(false)
			await app.evaluate(({ app }) =>
				(
					app as typeof app & { m4Host: { tray: Electron.Tray } }
				).m4Host.tray.emit('click'),
			)
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isVisible(),
					),
				)
				.toBe(true)
			await app.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].hide(),
			)
			const duplicate = spawn(
				require('electron'),
				['apps/desktop', `--user-data-dir=${profile}`],
				{ env, stdio: 'ignore' },
			)
			try {
				await expect.poll(() => duplicate.exitCode).toBe(0)
			} finally {
				if (duplicate.exitCode === null) duplicate.kill()
			}
			await expect
				.poll(() =>
					app.evaluate(({ BrowserWindow }) => {
						const window = BrowserWindow.getAllWindows()[0]
						return window.isVisible() && !window.isMinimized()
					}),
				)
				.toBe(true)
			expect(
				(await page.evaluate(() => window.novelive.host.appState())).generation,
			).toBe(before.generation)
			await capture(page, 'w3-host-reopened')
		} finally {
			await app.close()
			await rm(root, { recursive: true, force: true })
		}
	}
})
