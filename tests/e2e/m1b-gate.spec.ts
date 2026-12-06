import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import {
	combineCassettes,
	configuration,
	original,
	recoveredWriter,
	rejectedWriter,
} from '../fixtures/cassettes/m1b-gate/fixture'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

async function capture(page: Page, name: string) {
	const nativeScroll = await page.evaluate(() =>
		[...document.querySelectorAll<HTMLElement>('*')]
			.filter(
				(el) => el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1,
			)
			.filter((el) => {
				const style = getComputedStyle(el)
				return (
					['auto', 'scroll'].includes(style.overflowY) &&
					style.scrollbarWidth !== 'none' &&
					getComputedStyle(el, '::-webkit-scrollbar').display !== 'none'
				)
			})
			.map((el) => el.className),
	)
	expect(nativeScroll).toEqual([])
	const evidence = process.env.NL_M1B_GATE_EVIDENCE
	if (evidence)
		await page.screenshot({
			path: join(evidence, `${name}.png`),
			animations: 'disabled',
		})
}

test('M1b make and play publishes through both confirmation points in real Electron', async () => {
	test.setTimeout(120_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m1b-gate-'))
	try {
		const source = join(root, '纸船与灯火.txt')
		const projects = join(root, 'projects')
		const cassette = join(root, 'cassette')
		await mkdir(projects)
		await mkdir(cassette)
		await writeFile(source, original)
		await combineCassettes(cassette)
		skipOnboarding(join(root, 'profile'))
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_REPLAY: 'strict',
				NL_CASSETTE_DIR: cassette,
				NL_REPLAY_DELAY_MS: '35',
			},
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(
				({ dialog, BrowserWindow }, answers) => {
					dialog.showOpenDialog = async () => ({
						canceled: false,
						filePaths: [answers.shift() ?? ''],
					})
					BrowserWindow.getAllWindows()[0].setContentSize(1280, 800)
				},
				[source, projects],
			)
			const setWritingModel = (model: string) =>
				page.evaluate(
					(model) =>
						window.novelive.call('config.update', {
							models: { writing: { model } },
						}).promise,
					model,
				)
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				(patch) => window.novelive.call('config.update', patch).promise,
				configuration,
			)
			await page.getByRole('link', { name: '新建工程' }).click()
			await page.getByRole('button', { name: '选择原文' }).click()
			await page.getByRole('button', { name: '选择文件夹' }).click()
			await page.getByRole('button', { name: '下一步', exact: true }).click()
			await expect(
				page.locator('[aria-current="step"]', { hasText: '核对信息' }),
			).toBeVisible()
			await capture(page, '01-import')
			const project = join(projects, '纸船与灯火')
			function published() {
				using db = new DatabaseSync(join(project, 'project.db'), {
					readOnly: true,
				})
				return db
					.prepare(
						"SELECT chapter_id FROM chapter WHERE user_state = 'published' ORDER BY ord",
					)
					.all()
					.map(({ chapter_id }) => chapter_id)
			}
			expect(await readFile(join(project, 'source/original.txt'), 'utf8')).toBe(
				original,
			)
			await page.getByRole('button', { name: '跳过核对' }).click()
			// 自动定稿（task 06）：盒带按自动定稿录制——准备阶段画完候选即
			// 自动定稿画风与角色卡，firstChapterReady 成立时第一章自动开工；
			// 请求流与录制一致，创作者到工作台看到的是已定稿的卡。
			await page.getByRole('switch', { name: '自动定稿' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			// 视觉设定工作台（task 06）：确认点 1 的三选一被卡片定稿取代。
			// 自动定稿开时准备完成即开工，工作台里画风卡与 Ada 角色卡都已定稿，
			// 候选版本按组列出版本历史。作品的相位不再停在确认点（无章节行时
			// 是 preview/制作中），书库与制作页都没有门禁链接——直接导航到工作台。
			// 开始制作是异步的：它先跑完 import.revise（把自动定稿写进 work.json）
			// 才 navigate 回概览。等这次导航落定再改写 hash——改早会被向导自己
			// 的 navigate 覆盖回概览。准备跑完后 visual 快照不再因开工消失
			// （视觉活动已发生），工作台任何时候都可达。
			await expect(page).toHaveURL(/#\/work\/[^/?]+(\?.*)?$/, {
				timeout: 30_000,
			})
			await page.evaluate(() => {
				const match = location.hash.match(/\/work\/([^/?]+)/)
				if (match) location.hash = `/work/${match[1]}/visual`
			})
			// 工作台页（testid 锚点）：自动定稿开时第一张卡（画风）已选中，
			// 两张卡都是已定稿，rail 里画风卡与角色卡都在。
			await expect(page.getByTestId('visual-page')).toBeVisible({
				timeout: 60_000,
			})
			await expect(page.getByTestId('visual-rail-item-style')).toBeVisible()
			const adaItem = page
				.getByTestId('visual-rail')
				.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
			await expect(adaItem).toBeVisible({ timeout: 60_000 })
			await expect(
				page.getByTestId('card-status').filter({ hasText: '已定稿' }).first(),
			).toBeVisible()
			// 候选 img 全部真的加载出来（快照 cachePath 经 novelive://cache 服务）。
			await expect
				.poll(
					() =>
						page
							.getByTestId('visual-page')
							.locator('img')
							.evaluateAll(
								(images) =>
									images.length > 0 &&
									images.every(
										(image) =>
											image instanceof HTMLImageElement &&
											image.complete &&
											image.naturalWidth > 0,
									),
							),
					{ timeout: 60_000 },
				)
				.toBe(true)
			await capture(page, '02-visual-workbench')
			// 第一章已在制作：停止入口在制作页头部。
			await page.evaluate(() => {
				const match = location.hash.match(/\/work\/([^/?]+)/)
				if (match) location.hash = `/work/${match[1]}/production`
			})
			await page.getByRole('button', { name: '立即停止' }).click()
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '立即停止' })
				.click()
			await page.getByRole('button', { name: '继续制作' }).click()
			await page
				.getByRole('link', { name: '确认第一章' })
				.click({ timeout: 60_000 })
			await expect(page.getByText(/确认点 2/)).toBeVisible()
			await expect(page.getByRole('link', { name: '试玩第一章' })).toBeVisible()
			expect(published()).toEqual(['ch0001'])
			await capture(page, '03-confirm-first')
			const priorUrl = await page.evaluate(() => location.hash)
			const workId = priorUrl.match(/\/work\/([^/?]+)/)?.[1]
			expect(workId).toBeTruthy()
			const firstChapter = { workId: workId as string, chapterId: 'ch0001' }
			const editorUrl = `#/work/${workId}/edit?chapterId=ch0001`
			await page.evaluate((hash) => {
				location.hash = hash
			}, editorUrl)
			const banners = page.getByRole('region', { name: '新标记提议' })
			const dusk = banners.filter({ hasText: 'dusk-glow' })
			const boat = banners.filter({ hasText: 'boat-trail' })
			await expect(dusk.getByText('逐字')).toBeVisible()
			await expect(dusk.getByText('color: #aabbff;')).toBeVisible()
			await expect(boat.getByText('整段')).toBeVisible()
			// 先断言横幅在视口内：之后的点击（高级模式、菜单）会触发滚动，
			// 把横幅顶出视口属于正常的跟随交互，不应影响此断言。
			await expect(dusk).toBeInViewport()
			await expect(boat).toBeInViewport()
			// 文本标记现在是高级模式 NVS 工具栏上的 Dropdown（不再是 <select>）：
			// 菜单项只在展开菜单时渲染，断言前先切到高级模式、展开菜单再读 menuitem。
			const marks = page.getByRole('button', { name: '文本标记' })
			const marksMenu = page.getByRole('menu', { name: '文本标记' })
			const markItem = (name: string) =>
				marksMenu.getByRole('menuitem', { name, exact: true })
			await page.getByRole('button', { name: '高级模式' }).click()
			await expect(marks).toBeVisible()
			await marks.click()
			await expect(markItem('dusk-glow')).toHaveCount(0)
			await page.keyboard.press('Escape')
			await capture(page, '06-editor-pending-marks')
			await dusk.getByRole('button', { name: '接受标记' }).click()
			await expect(dusk).toHaveCount(0)
			await marks.click()
			await expect(markItem('dusk-glow')).toHaveCount(1)
			await page.keyboard.press('Escape')
			await boat.getByRole('button', { name: '拒绝标记' }).click()
			await expect(banners).toHaveCount(0)
			await marks.click()
			await expect(markItem('boat-trail')).toHaveCount(0)
			await page.keyboard.press('Escape')
			const reopened = await page.evaluate(
				(target) => window.novelive.call('editor.open', target).promise,
				firstChapter,
			)
			expect(reopened.chapter.markSuggestions).toEqual([])
			expect(reopened.settings.customMarks).toEqual({
				'dusk-glow': { css: 'color: #aabbff;', perChar: true },
			})
			await capture(page, '07-editor-marks-resolved')
			await page.evaluate((hash) => {
				location.hash = hash
			}, priorUrl)
			await page.getByRole('link', { name: '试玩第一章' }).click()
			await expect(
				page.locator('.nl-text-display').filter({
					hasText: '暮色中，一只纸船从桥下漂过。',
				}),
			).toBeVisible()
			await expect(page.locator('canvas')).toBeVisible()
			await capture(page, '04-play-chapter-one')
			await page.goBack()
			await setWritingModel(rejectedWriter)
			await page.getByRole('button', { name: '继续制作' }).click()
			const second = page.getByRole('listitem').filter({ hasText: '灯火' })
			await expect(second.getByRole('button', { name: '重试' })).toBeVisible()
			await expect(second.getByText(/模型请求的配置无效/)).toBeVisible()
			await setWritingModel(recoveredWriter)
			await second.getByRole('button', { name: '重试' }).click()
			await expect(second.getByText('已发布', { exact: true })).toBeVisible({
				timeout: 20_000,
			})
			await expect(second.getByText('需要处理', { exact: true })).toBeVisible()
			await expect(
				second.getByText(/无法生成 1 张图像，已先用占位图代替/),
			).toBeVisible()
			await expect(second.getByText(/模型请求的配置无效/)).toHaveCount(0)
			await expect(
				page.getByText('1 章需要处理', { exact: true }),
			).toBeVisible()
			await expect(page.getByText(/制作已暂停/)).toHaveCount(0)
			// 章节行的「运行记录」深链到运行记录页：?chapter 重定向到该章
			// 最近一次执行（重试后发布的执行）。失败的那次执行是否单列取决于
			// 后端分组（合同未定），所以两种形态都接受：列表里另有带
			// 「需要处理」的灯火执行行，或当前执行自身的条目保留升级出局状态。
			// ?chapter 重定向（replace）到该章最近一次执行的 ?run= 深链；
			// 标题是执行标题——章标题含原书自带章名（「第二章 灯火」），用制作次数匹配。
			await second.getByRole('link', { name: '运行记录' }).click()
			await expect(
				page.getByRole('heading', { name: /第 2 章 · .+ · 第 \d+ 次制作/ }),
			).toBeVisible({ timeout: 15_000 })
			await expect(page).toHaveURL(/runs\?run=chapter/)
			// 配置无效的拒绝是不可恢复错误：那一章的制作执行以已中断收场，
			// 在视图 A 列表里单列。回到列表打开那次失败执行（行本身是 button，
			// 用第二章标题加状态 Chip 过滤，避开第一章的已中断行）。
			await page.getByRole('link', { name: '← 运行记录' }).click()
			await expect(
				page.getByRole('heading', { name: '运行记录' }),
			).toBeVisible()
			const failedExecution = page
				.getByRole('button', {
					name: /第 2 章 · 第二章 灯火[\s\S]*(需要处理|已中断)/,
				})
				.first()
			await expect(failedExecution).toBeVisible()
			await failedExecution.click()
			await expect(page).toHaveURL(/runs\?run=chapter/)
			// 写剧本步里是失败的那次写剧本（已中断的执行默认展开最后一步，
			// 写剧本若不是展开状态就先点开）。
			const writeStep = page.getByRole('button', { name: /^写剧本/ })
			await expect(writeStep).toBeVisible({ timeout: 15_000 })
			if ((await writeStep.getAttribute('aria-expanded')) !== 'true')
				await writeStep.click()
			// 写剧本步里已中断的条目（章节规划或场景写作——拒绝发生在哪一步
			// 取决于剧本管线进度）：打开它就能看到那次尝试的错误句。
			const writeItemRow = page
				.getByRole('button', { name: /第 2 章[\s\S]*已中断/ })
				.first()
			await expect(writeItemRow).toBeVisible()
			await writeItemRow.click()
			// 条目抽屉里能看到升级出局的那次尝试：错误句带配置无效的原因。
			const inspector = page.getByRole('dialog')
			await expect(inspector).toBeVisible()
			await expect(
				inspector.getByText(/模型请求的配置无效/).first(),
			).toBeVisible({ timeout: 15_000 })
			await capture(page, '05-chapter-two-published')
			expect(published()).toEqual(['ch0001', 'ch0002'])
			const registry = JSON.parse(
				await readFile(join(project, 'assets/asset-registry.json'), 'utf8'),
			)
			expect(registry.entries).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: 'room/day', status: 'drawn' }),
					expect.objectContaining({ id: 'room/night', status: 'placeholder' }),
				]),
			)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('M1b Electron refuses a zero-budget production request before transport', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-m1b-spend-'))
	let providerCalls = 0
	const provider = createServer((_request, response) => {
		providerCalls++
		response.writeHead(400).end('Unexpected provider request')
	})
	try {
		await new Promise<void>((resolve, reject) => {
			provider.once('error', reject)
			provider.listen(0, '127.0.0.1', resolve)
		})
		const address = provider.address()
		if (!address || typeof address === 'string')
			throw new Error('Missing stub address')
		const baseUrl = `http://127.0.0.1:${address.port}/v1`
		const projects = join(root, 'projects')
		const source = join(root, '纸船与灯火.txt')
		await mkdir(projects)
		await writeFile(source, original)
		skipOnboarding(join(root, 'profile'))
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
			env: {
				...process.env,
				ELECTRON_RENDERER_URL: '',
				NL_REPLAY: 'record',
				NL_PRODUCTION_CASSETTE_DIR: join(root, 'cassette'),
				NL_IMAGE_BASE_URL: baseUrl,
				NL_IMAGE_API_KEY: 'offline-placeholder',
				NL_E2E: '1',
			},
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				() =>
					window.novelive.call('debug.setRunBudget', {
						budget: { tokens: 0, images: 0 },
					}).promise,
			)
			await page
				.evaluate(
					async ({ configuration, baseUrl, projects, source }) => {
						const models = {
							fast: { ...configuration.models.fast, baseUrl },
							main: { ...configuration.models.main, baseUrl },
							writing: { ...configuration.models.writing, baseUrl },
							visual: { ...configuration.models.visual, baseUrl },
							image: { ...configuration.models.image, baseUrl },
						}
						await window.novelive.call('config.update', { models }).promise
						return window.novelive.call('import.file', {
							folder: projects,
							sourcePath: source,
							title: '纸船与灯火',
							encoding: 'utf-8',
							references: [],
						}).promise
					},
					{ configuration, baseUrl, projects, source },
				)
				.then(async (imported) => {
					if (imported.status !== 'ready')
						throw new Error('Fixture import failed')
					// D2 explicit start: production.start resolves once preparation
					// is launched; the zero budget refuses the very first model call,
					// and the preparation failure state carries the refusal — the
					// strongest form of "refused before transport" is that the
					// provider never sees a single request (asserted below).
					await page.evaluate(
						(workId) =>
							window.novelive
								.call('production.start', { workId })
								.promise.catch(() => undefined),
						imported.workId,
					)
					await expect
						.poll(
							async () => {
								const snapshot = await page.evaluate(
									(workId) =>
										window.novelive.call('production.get', { workId }).promise,
									imported.workId,
								)
								return snapshot.preparation?.status === 'failed'
									? (snapshot.preparation.error?.message ?? '')
									: ''
							},
							{ timeout: 20_000 },
						)
						.toContain('超出工程预算')
				})
			expect(providerCalls).toBe(0)
		} finally {
			await app.close()
		}
	} finally {
		if (provider.listening)
			await new Promise<void>((resolve) => provider.close(() => resolve()))
		await rm(root, { recursive: true, force: true })
	}
})

test('M1b creation surfaces an unresolved synthesis and does not redispatch after reopening', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-m1b-synthesis-'))
	const combined = join(root, 'combined-cassette')
	const projects = join(root, 'projects')
	const source = join(root, '纸船与灯火.txt')
	const director = 'loopback-unresolved-synthesis'
	const calls: string[] = []
	const provider = createServer(async (request, response) => {
		const chunks = []
		for await (const chunk of request) chunks.push(chunk)
		const { model } = JSON.parse(Buffer.concat(chunks).toString())
		calls.push(`${request.url}: ${model}`)
		response
			.writeHead(503, { 'content-type': 'application/json' })
			.end(JSON.stringify({ error: { message: 'Service unavailable' } }))
	})
	try {
		await Promise.all([
			mkdir(combined),
			mkdir(projects),
			writeFile(source, original),
		])
		await combineCassettes(combined)
		await new Promise<void>((resolve, reject) => {
			provider.once('error', reject)
			provider.listen(0, '127.0.0.1', resolve)
		})
		const address = provider.address()
		if (!address || typeof address === 'string')
			throw new Error('Missing stub address')
		const baseUrl = `http://127.0.0.1:${address.port}/v1`
		skipOnboarding(join(root, 'profile'))
		const launch = () =>
			electron.launch({
				executablePath: require('electron'),
				args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
				env: {
					...process.env,
					ELECTRON_RENDERER_URL: '',
					NL_REPLAY: 'replay',
					NL_PRODUCTION_CASSETTE_DIR: combined,
					NL_IMAGE_BASE_URL: baseUrl,
					NL_IMAGE_API_KEY: 'offline-placeholder',
					NL_E2E: '1',
				},
			})
		// D2 explicit start: import no longer launches preparation on its own,
		// the test drives production exactly the way a creator would. The command
		// rejection is expected (the provider 503s); the alert is the assertion.
		const driveProduction = (
			page: Page,
			workId: string,
			command: 'production.start' | 'production.continue',
		) =>
			page.evaluate(
				({ id, command }) =>
					window.novelive
						.call(command, { workId: id })
						.promise.catch(() => undefined),
				{ id: workId, command },
			)
		const expectProductionError = async (
			page: Page,
			workId: string,
			command: 'production.start' | 'production.continue' = 'production.start',
		) => {
			await page.evaluate((id) => {
				location.hash = `/work/${id}/production`
			}, workId)
			await driveProduction(page, workId, command)
			// Kernel-era transport (spec §2.5): pi-ai retries the 503 within its
			// maxRetries budget, the failure still surfaces as the network class,
			// and production does not redispatch the step on its own.
			await expect(page.getByRole('alert')).toContainText(
				'无法连接模型服务，请检查网络后重试。',
			)
		}
		const getPage = async (app: Awaited<ReturnType<typeof launch>>) => {
			await app.evaluate(({ dialog }) => {
				dialog.showMessageBox = async () => ({
					response: 1,
					checkboxChecked: false,
				})
			})
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				() =>
					window.novelive.call('debug.setRunBudget', {
						budget: { tokens: 1_000_000, images: 0 },
					}).promise,
			)
			return page
		}
		const app = await launch()
		let workId: string
		try {
			const page = await getPage(app)
			const imported = await page.evaluate(
				async ({ models, baseUrl, director, projects, source }) => {
					await window.novelive.call('config.update', {
						models: {
							fast: { ...models.fast, baseUrl },
							main: { ...models.main, baseUrl, model: director },
							writing: { ...models.writing, baseUrl },
							visual: { ...models.visual, baseUrl },
							image: { ...models.image, baseUrl },
						},
					}).promise
					return window.novelive.call('import.file', {
						folder: projects,
						sourcePath: source,
						title: '纸船与灯火',
						encoding: 'utf-8',
						references: [],
					}).promise
				},
				{ models: configuration.models, baseUrl, director, projects, source },
			)
			if (imported.status !== 'ready') throw new Error('Fixture import failed')
			workId = imported.workId
			await expectProductionError(page, workId)
			// pi-ai's transport retry (spec §2.5: maxRetries 2) means the 503 was
			// attempted three times before the failure surfaced; production itself
			// never redispatches the failed synthesis step.
			expect(calls).toEqual(
				Array.from({ length: 3 }, () => `/v1/chat/completions: ${director}`),
			)
		} finally {
			await app.close()
		}
		const reopened = await launch()
		try {
			// D2 explicit start: reopening never resumes on its own; the creator
			// continues the crashed preparation, which re-attempts the synthesis.
			await expectProductionError(
				await getPage(reopened),
				workId,
				'production.continue',
			)
			// Kernel-era journal semantics (spec §2.6): an interrupted run is
			// re-attempted rather than checkpointed, so continuing retries the
			// synthesis — with the provider still down every attempt fails and
			// the unresolved error surfaces again instead of silently clearing.
			// Nothing may succeed or dispatch beyond the retried synthesis.
			expect(calls.length).toBeGreaterThan(3)
			expect(new Set(calls)).toEqual(
				new Set([`/v1/chat/completions: ${director}`]),
			)
		} finally {
			await reopened.close()
		}
	} finally {
		if (provider.listening)
			await new Promise<void>((resolve) => provider.close(() => resolve()))
		await rm(root, { recursive: true, force: true })
	}
})

test('M1b creation surfaces a writing budget pause and resumes without repeat dispatch', async () => {
	test.setTimeout(120_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-m1b-soft-stop-'))
	const combined = join(root, 'combined-cassette')
	const projects = join(root, 'projects')
	const source = join(root, '纸船与灯火.txt')
	const project = join(projects, '纸船与灯火')
	const writer = 'loopback-writing-budget'
	const script =
		'scene 纸船\nsource p0001-p0003\n\n: 暮色中，一只纸船从桥下漂过。'
	const calls: { model: string; tools: string[]; messages: unknown }[] = []
	const unexpected: string[] = []
	// Kernel-era writer flow (spec §4.3/§4.4): chapter.plan once, scene.write
	// as a check_nvs probe plus a submit_scene turn, ledger.update at chapter
	// close; the review lanes ride the writing slot (see the role remap in the
	// model config below). One scene covers the single fixture paragraph.
	const toolSse = (
		name: string,
		args: unknown,
		usage = { prompt_tokens: 100, completion_tokens: 100 },
	) => {
		const events = [
			{
				choices: [
					{
						index: 0,
						delta: {
							role: 'assistant',
							tool_calls: [
								{
									index: 0,
									id: 'call_loopback',
									type: 'function',
									function: { name, arguments: JSON.stringify(args) },
								},
							],
						},
						finish_reason: null,
					},
				],
			},
			{
				choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
				usage,
			},
		]
		return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
	}
	const provider = createServer(async (request, response) => {
		if (request.url !== '/v1/chat/completions') {
			unexpected.push(request.url ?? '')
			response.writeHead(400).end('Unexpected provider request')
			return
		}
		const chunks = []
		for await (const chunk of request) chunks.push(chunk)
		const body = JSON.parse(Buffer.concat(chunks).toString())
		if (body.model !== writer) {
			unexpected.push(`${request.url}: ${body.model}`)
			response.writeHead(400).end('Unexpected provider request')
			return
		}
		const tools = (body.tools ?? [])
			.map((tool: { function?: { name?: string } }) => tool.function?.name)
			.filter((name: unknown): name is string => typeof name === 'string')
		calls.push({ model: body.model, tools, messages: body.messages })
		const sse = (payload: string) =>
			response
				.writeHead(200, { 'content-type': 'text/event-stream' })
				.end(payload)
		if (tools.includes('submit_plan'))
			// The plan carries the usage spike that pushes the run over the soft
			// budget line: the write step's scene.write admission is then refused
			// and the step pauses on budget inside the write step itself. (The
			// ledger close deliberately swallows its own failures, so a pause
			// there would never surface.)
			return sse(
				toolSse(
					'submit_plan',
					{
						scenes: [
							{
								title: '纸船',
								from: 'p0001',
								to: 'p0003',
								cast: [],
								beats: ['the paper boat drifts under the bridge'],
								targetLines: 1,
							},
						],
					},
					{ prompt_tokens: 79_900, completion_tokens: 100 },
				),
			)
		if (tools.includes('submit_scene')) {
			const toolResults = body.messages.filter(
				(message: { role?: string }) => message.role === 'tool',
			).length
			if (toolResults === 0) return sse(toolSse('check_nvs', { nvs: script }))
			return sse(toolSse('submit_scene', { nvs: script, proposedMarks: [] }))
		}
		if (tools.includes('submit_ledger'))
			return sse(
				toolSse('submit_ledger', { facts: [], injuries: [], openThreads: [] }),
			)
		if (tools.includes('submit_review'))
			return sse(toolSse('submit_review', { issues: [] }))
		if (tools.includes('submit_style_review'))
			return sse(toolSse('submit_style_review', { issues: [] }))
		unexpected.push(`unscripted kernel tools: ${tools.join(',')}`)
		response.writeHead(400).end('Unscripted kernel request')
	})
	try {
		await Promise.all([
			mkdir(projects),
			mkdir(combined),
			writeFile(source, original),
		])
		await combineCassettes(combined)
		await new Promise<void>((resolve, reject) => {
			provider.once('error', reject)
			provider.listen(0, '127.0.0.1', resolve)
		})
		const address = provider.address()
		if (!address || typeof address === 'string')
			throw new Error('Missing stub address')
		const baseUrl = `http://127.0.0.1:${address.port}/v1`
		skipOnboarding(join(root, 'profile'))
		const launch = () =>
			electron.launch({
				executablePath: require('electron'),
				args: ['apps/desktop', `--user-data-dir=${join(root, 'profile')}`],
				env: {
					...process.env,
					ELECTRON_RENDERER_URL: '',
					NL_REPLAY: 'replay',
					NL_PRODUCTION_CASSETTE_DIR: combined,
					NL_IMAGE_BASE_URL: baseUrl,
					NL_IMAGE_API_KEY: 'offline-placeholder',
					NL_E2E: '1',
				},
			})
		const openQueue = async (page: Page) => {
			await page.getByRole('button', { name: /^全局制作状态：/ }).click()
			return page.getByRole('dialog', { name: '制作队列' })
		}
		const close = async (app: Awaited<ReturnType<typeof launch>>) => {
			await app.evaluate(({ dialog }) => {
				dialog.showMessageBox = async () => ({
					response: 1,
					checkboxChecked: false,
				})
			})
			await app.close()
		}
		const app = await launch()
		try {
			await app.evaluate(
				({ dialog }, answers) => {
					dialog.showOpenDialog = async () => ({
						canceled: false,
						filePaths: [answers.shift() ?? ''],
					})
				},
				[source, projects],
			)
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				() =>
					window.novelive.call('debug.setRunBudget', {
						budget: { tokens: 100_000, images: 0, softFraction: 0.8 },
					}).promise,
			)
			await page.evaluate(
				({ models }) =>
					window.novelive.call('config.update', {
						models,
						// The reviewer lanes must reach the scripted provider too, but
						// synthesis and digest share the main slot and are served from
						// the combined cassette by hash — remap only the reviewer role
						// onto the writing slot so the loopback answers both stages.
						production: { roleModels: { 'reviewer-script': 'writing' } },
					}).promise,
				{
					models: {
						fast: { ...configuration.models.fast, baseUrl },
						main: { ...configuration.models.main, baseUrl },
						writing: {
							...configuration.models.writing,
							baseUrl,
							model: writer,
						},
						visual: { ...configuration.models.visual, baseUrl },
						image: { ...configuration.models.image, baseUrl },
					},
				},
			)
			await page.getByRole('link', { name: '新建工程' }).click()
			await page.getByRole('button', { name: '选择原文' }).click()
			await page.getByRole('button', { name: '选择文件夹' }).click()
			await page.getByRole('button', { name: '下一步', exact: true }).click()
			await page.getByRole('button', { name: '跳过核对' }).click()
			await page.getByRole('button', { name: '开始制作' }).click()
			// 视觉设定工作台（task 06）：确认点 1 的三选一被卡片定稿取代。
			// 自动定稿默认关（本测试没翻开关）——准备停在草稿卡上，创作者在
			// 工作台逐张定稿：先定稿画风卡放行造型候选的首批补画，等 Ada 的
			// 候选画出来再定稿角色卡。firstChapterReady 一旦成立第一章自动开工
			// （定稿动作本身是放行，不是闸门后的第二次确认）。概览页在
			// 工作台未放行时挂出视觉设定链接——经它进工作台而不是手写
			// hash，导航与创作者实际路径一致。
			await page
				.getByRole('link', { name: '视觉设定' })
				.click({ timeout: 60_000 })
			await expect(page.getByTestId('visual-page')).toBeVisible({
				timeout: 60_000,
			})
			// 先定稿画风卡：造型候选的首批补画由这次定稿触发。
			await page.getByTestId('visual-rail-item-style').click()
			await page.getByTestId('card-finalize').click()
			// Ada 的候选画出来（定稿角色卡的前提是候选已具备）再定稿角色卡。
			// rail 项的 testid 按 cardId 命名（设定集角色 id，Ada 不字面出现）——
			// 先按可见文本找到 Ada 的卡再进。
			const adaItem = page
				.getByTestId('visual-rail')
				.locator('[data-testid^="visual-rail-item-"]', { hasText: 'Ada' })
			await adaItem.click({ timeout: 60_000 })
			await expect(page.getByTestId('character-card')).toBeVisible()
			// 候选组按 costumeId 挂 testid：等任一候选 img 真的渲染出来
			// （首批补画是真实出图，完成前组里没有版本）。
			await expect(
				page.locator('[data-testid^="candidate-"]').first(),
			).toBeVisible({ timeout: 60_000 })
			await page.getByTestId('card-finalize').click()
			// 这次定稿触发开工：工作台弹出去留确认（规格「触发开工的那次定稿
			// 弹确认」——提示不是闸门，制作已在后台开工）。选「去制作页」，
			// 预算暂停的横幅与章节行都在制作页。开工后页头计数行也有同名
			// 链接——按 testid 点对话框里那个（start-confirm-ok）。
			await page.getByTestId('start-confirm-ok').click()
			// Kernel-era write step (spec §4.3): the chapter.plan run finishes
			// with a usage spike over the soft budget line, so the scene.write
			// admission is refused before transport and the write step pauses on
			// budget inside the write step itself.
			// The pause surfaces only after the plan response is fully consumed,
			// the admission refusal propagates through the kernel step and the
			// snapshot round-trips over IPC — seconds of in-process work even on
			// an idle machine, and the suite runs several Electron apps at once.
			await expect(page.getByText(/制作花费达到预算上限，已暂停/)).toBeVisible({
				timeout: 30_000,
			})
			const queue = await openQueue(page)
			await expect(queue.getByText('已暂停：模型预算不足')).toBeVisible({
				timeout: 10_000,
			})
			const writerCalls = calls.filter(({ model }) => model === writer)
			// Exactly one request reached the provider — the plan. Every later
			// write-step admission was refused before transport.
			expect(writerCalls).toHaveLength(1)
			expect(writerCalls[0].tools).toContain('submit_plan')
			expect(unexpected).toEqual([])
			await capture(page, '08-writing-budget-paused')
		} finally {
			await close(app)
		}
		const resumed = await launch()
		try {
			const page = await resumed.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			await page.evaluate(
				() =>
					window.novelive.call('debug.setRunBudget', {
						budget: { tokens: 200_000, images: 0, softFraction: 0.8 },
					}).promise,
			)
			await page.evaluate(
				(image) =>
					window.novelive.call('config.update', { models: { image } }).promise,
				{
					...configuration.models.image,
					baseUrl,
					model: 'loopback-draw-budget',
				},
			)
			const queue = await openQueue(page)
			await expect(queue.getByText('已暂停：模型预算不足')).toBeVisible({
				timeout: 10_000,
			})
			await queue.getByRole('button', { name: '继续制作' }).click()
			await expect
				.poll(
					() =>
						readFile(
							join(project, 'source/production/ch0001/draft.nvs'),
							'utf8',
						).catch(() => ''),
					{ timeout: 30_000 },
				)
				.toContain('暮色中，一只纸船从桥下漂过。')
			await expect
				.poll(
					() => {
						using db = new DatabaseSync(join(project, 'project.db'), {
							readOnly: true,
						})
						return db
							.prepare(
								"SELECT status FROM run_step WHERE purpose = 'write' ORDER BY rowid DESC LIMIT 1",
							)
							.get()
					},
					{ timeout: 30_000 },
				)
				.toEqual({ status: 'completed' })
			await expect
				.poll(
					() => {
						using db = new DatabaseSync(join(project, 'project.db'), {
							readOnly: true,
						})
						return db
							.prepare(
								"SELECT purpose FROM run_step WHERE error_type = 'budget_paused' ORDER BY rowid DESC LIMIT 1",
							)
							.get()
					},
					{ timeout: 30_000 },
				)
				.toEqual({ purpose: 'draw' })
			await expect(queue.getByText('已暂停：模型预算不足')).toBeVisible({
				timeout: 10_000,
			})
			// Journal reuse (spec §2.6): the resumed write step reuses the
			// finished chapter.plan run instead of dispatching it again — the
			// provider sees exactly one plan (from the first run) followed by the
			// scene.write probe and submit turns the pause had refused. The
			// ledger close and the review lanes are answered from the combined
			// cassette because their inputs match the recorded gate chapter.
			const writerCalls = calls.filter(
				({ tools }) =>
					tools.includes('submit_plan') ||
					tools.includes('submit_scene') ||
					tools.includes('submit_ledger'),
			)
			expect(writerCalls).toHaveLength(3)
			expect(writerCalls[0].tools).toContain('submit_plan')
			expect(
				writerCalls.slice(1).some(({ tools }) => tools.includes('submit_plan')),
			).toBe(false)
			expect(unexpected).toEqual([])
			await capture(page, '09-writing-budget-resumed')
		} finally {
			await close(resumed)
		}
	} finally {
		if (provider.listening)
			await new Promise<void>((resolve) => provider.close(() => resolve()))
		await rm(root, { recursive: true, force: true })
	}
})
