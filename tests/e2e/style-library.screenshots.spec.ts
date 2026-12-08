import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CommandInput } from '@novelive/creator/contract'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	type Page,
	test,
} from '@playwright/test'
import {
	e2eUserDescription,
	imageModel,
	runnerReferenceKeys,
} from '../fixtures/cassettes/style-library/fixture'
import { referencePng } from '../fixtures/cassettes/style-library/images'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

/**
 * 画风库截图规格：1440×900，深色/浅色两套主题。覆盖列表页（多个不同
 * 状态的画风）、新建对话框、分析中详情、review 详情（样本+试画对比）、
 * ready 详情。PNG 存 evidence 目录（NL_STYLE_SHOT_DIR 覆盖输出位置，
 * 默认 /tmp）。全部 strict 回放合成磁带——与 style-library.spec.ts 同一套
 * 离线模型配置；真实进度由 IPC 驱动到目标状态后截图，不靠固定 sleep。
 */

const cassetteSource = 'tests/fixtures/cassettes/style-library/cassette.jsonl'
const outputDir =
	process.env.NL_STYLE_SHOT_DIR ?? '.workflow/evidence/style-samples/ui'

/**
 * 启动前预写的 config.json：只负责把主题落盘。形状严格对齐应用自己写出的
 * 配置（空模型槽、inheritFast 缺省 true、无 family）——严格 schema 对未知键
 * 和非缺省取值判 invalid_fields 回落默认浅色，所以这里不放离线模型。渲染
 * 进程只在 creator.ready 读一次配置（IPC config.update 不触发 React 重取，
 * 外部改写不会回流到 useAppearance，见 design 复核 finding 1），主题必须在
 * 首次读取前就落盘才能验证真实深色首屏；离线模型不影响外观，照常走 IPC。
 */
function blankConfigFile(theme: 'light' | 'dark', projectDir: string): string {
	const blank = {
		format: 'openai-completions' as const,
		compat: 'auto' as const,
		baseUrl: 'https://api.openai.com/v1',
		model: '',
		contextWindow: null,
		apiKey: '',
	}
	return JSON.stringify({
		theme,
		language: 'zh-CN',
		projectDir,
		models: {
			fast: { ...blank },
			main: { ...blank, inheritFast: true },
			writing: { ...blank, inheritFast: true },
			visual: { ...blank, inheritFast: true },
			image: {
				baseUrl: 'https://api.openai.com/v1',
				model: '',
				apiKey: '',
				concurrency: 8,
				retries: 3,
				quality: 'high',
				nativeMaxEdge: 1536,
				postProcess: 'single',
				upscaleTier: 'anime',
			},
		},
	})
}

/**
 * 离线模型配置（IPC config.update，与 style-library.spec.ts 同一套）：视觉走
 * openai-completions 的 `offline-style-visual-e2e`，图片走 seedream 的
 * `offline-style-image`。模型只影响后端回放解析，不需要外观重绘。
 */
function offlineModelConfiguration(): CommandInput<'config.update'> {
	const text = {
		baseUrl: 'https://relay.invalid/v1',
		apiKey: 'offline-placeholder',
		format: 'openai-completions' as const,
		compat: 'auto' as const,
		contextWindow: 100_000,
	}
	return {
		models: {
			fast: { ...text, model: 'offline-style-visual-e2e' },
			main: { ...text, model: 'offline-style-visual-e2e', inheritFast: false },
			writing: {
				...text,
				model: 'offline-style-visual-e2e',
				inheritFast: false,
			},
			visual: {
				...text,
				model: 'offline-style-visual-e2e',
				inheritFast: false,
			},
			image: {
				baseUrl: text.baseUrl,
				apiKey: text.apiKey,
				model: imageModel,
				nativeMaxEdge: 1536,
				concurrency: 1,
				retries: 0,
				quality: 'medium',
				postProcess: 'off',
				upscaleTier: 'anime',
				family: 'seedream',
			},
		},
	}
}

type Launch = {
	app: ElectronApplication
	page: Page
	root: string
}

async function launchApp(
	theme: 'light' | 'dark',
	delayMs: number,
	options: { failFirstSample?: boolean } = {},
): Promise<Launch> {
	const root = await mkdtemp(join(tmpdir(), 'novelive-style-shot-'))
	const cassette = join(root, 'cassette')
	await mkdir(cassette, { recursive: true })
	await copyFile(cassetteSource, join(cassette, 'cassette.jsonl'))
	if (options.failFirstSample) {
		// 与 style-library.spec.ts 同一手法：第一张样本（文件序第一条
		// generations 行）的回包换成供应商错误 data[0].error 形状。
		const jsonl = join(cassette, 'cassette.jsonl')
		const rows = (await readFile(jsonl, 'utf8'))
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line) as Record<string, unknown>)
		const firstEdit = rows.find((row) => row.path === '/v1/images/generations')
		if (!firstEdit) throw new Error('cassette has no image generation rows')
		const errorBody = Buffer.from(
			JSON.stringify({
				data: [
					{
						error: {
							code: 'service_unavailable',
							message:
								'Upstream provider temporarily unavailable: connection reset by peer',
						},
					},
				],
			}),
		).toString('base64')
		const rewritten = rows.map((row) =>
			row.key === firstEdit.key
				? {
						...row,
						status: 200,
						headers: { 'content-type': 'application/json' },
						body: { b64: errorBody },
					}
				: row,
		)
		await writeFile(
			jsonl,
			`${rewritten.map((row) => JSON.stringify(row)).join('\n')}\n`,
		)
	}
	const profile = join(root, 'profile')
	skipOnboarding(profile)
	const projectDir = join(root, 'project')
	await mkdir(projectDir, { recursive: true })
	// 主题 + 离线模型一次性预写：首屏即正确主题，无需也不可靠走 IPC 改主题。
	await writeFile(
		join(profile, 'config.json'),
		blankConfigFile(theme, projectDir),
	)
	const app = await electron.launch({
		executablePath: require('electron'),
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env: {
			...process.env,
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
			NL_CASSETTE_DIR: cassette,
			NL_REPLAY_DELAY_MS: String(delayMs),
		},
	})
	const page = await app.firstWindow()
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1440, 900)
	})
	await expect(page.getByText('创作端已就绪')).toBeAttached()
	// 主题真的落进 DOM 再继续——超时即真实的 config/appearance 应用 bug，
	// 而不是截图时序问题。
	await page.waitForFunction(
		(expected) => document.documentElement.dataset.theme === expected,
		theme,
		{ timeout: 15_000 },
	)
	// 离线模型走 IPC：后端回放解析即时生效，与外观解耦。
	await page.evaluate(
		(patch) => window.novelive.call('config.update', patch).promise,
		offlineModelConfiguration(),
	)
	return { app, page, root }
}

async function referenceFiles(root: string): Promise<string[]> {
	const dir = join(root, 'references')
	await mkdir(dir, { recursive: true })
	const paths: string[] = []
	for (const key of runnerReferenceKeys) {
		const file = join(dir, `${key}.png`)
		await writeFile(file, await referencePng(key, { mono: key === 'ink' }))
		paths.push(file)
	}
	return paths
}

/** 经 IPC 建一个画风、传齐八张参考图、开始分析。返回 styleId。 */
async function seedStyle(
	page: Page,
	root: string,
	name: string,
): Promise<string> {
	const created: unknown = await page.evaluate(
		(payload) =>
			window.novelive.call('styleLibrary.create', {
				name: payload.name,
				userDescription: payload.userDescription,
			}).promise,
		{ name, userDescription: e2eUserDescription },
	)
	if (
		!created ||
		typeof created !== 'object' ||
		!('id' in created) ||
		typeof created.id !== 'string'
	)
		throw new Error('styleLibrary.create 没有返回画风 id')
	const styleId = created.id
	const paths = await referenceFiles(root)
	// 上传字节在渲染进程里读不进磁盘文件——经 base64 在测试侧编码后传入。
	for (const path of paths) {
		const bytes = await readFile(path)
		await page.evaluate(
			(payload) =>
				window.novelive.call('styleLibrary.uploadReference', {
					styleId: payload.styleId,
					fileName: payload.fileName,
					bytesBase64: payload.bytesBase64,
				}).promise,
			{
				styleId,
				fileName: path.split('/').pop() ?? 'ref.png',
				bytesBase64: bytes.toString('base64'),
			},
		)
	}
	await page.evaluate(
		(id) =>
			window.novelive.call('styleLibrary.startAnalysis', { styleId: id })
				.promise,
		styleId,
	)
	return styleId
}

async function shot(page: Page, name: string) {
	await mkdir(outputDir, { recursive: true })
	await page.screenshot({
		path: join(outputDir, `${name}.png`),
		animations: 'disabled',
	})
}

/**
 * 详情页内容在 ScrollArea 里纵向滚动，900px 视口只看得见参考图——画风描述、
 * 样本待确认、参考资产、试画对比全在折叠下（design 复核 finding 2/4）。Playwright
 * 的 fullPage 只扩 document，扩不动固定高度的 overflow 容器，所以先把窗口
 * 内容高度撑到内容真实高度再整页截，截完恢复 1440×900。`name` 是 1440×900
 * 视口版（每页每主题保留一张），`name-full` 是全高完整版。
 */
async function shotDetail(app: ElectronApplication, page: Page, name: string) {
	await mkdir(outputDir, { recursive: true })
	// 先截 1440×900 视口版。
	await page.screenshot({
		path: join(outputDir, `${name}.png`),
		animations: 'disabled',
	})
	// 量出 ScrollArea 内容真实高度。
	const contentHeight = await page.evaluate(() => {
		// ScrollArea 视口的 scrollHeight 是内容真实高度；加上它距视口顶部的
		// 偏移（页头）就是窗口需要的内容高度。
		const detail = document.querySelector('[data-testid="style-detail"]')
		if (!detail) return 900
		let scroller: HTMLElement | null = detail.parentElement
		while (
			scroller &&
			scroller.scrollHeight <= scroller.clientHeight + 1 &&
			scroller !== document.body
		)
			scroller = scroller.parentElement
		const scrollHeight =
			scroller && scroller !== document.body
				? scroller.scrollHeight
				: detail.scrollHeight
		const topOffset = scroller
			? scroller.getBoundingClientRect().top
			: detail.getBoundingClientRect().top
		return Math.ceil(scrollHeight + Math.max(topOffset, 0)) + 24
	})
	const height = Math.min(Math.max(contentHeight, 900), 5000)
	await app.evaluate(({ BrowserWindow }, h) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1440, h)
	}, height)
	// 等布局重排（ScrollArea 高度随窗口变化）。
	await page.waitForFunction(
		() => {
			const detail = document.querySelector('[data-testid="style-detail"]')
			if (!detail) return false
			const rect = detail.getBoundingClientRect()
			return rect.bottom <= window.innerHeight + 2
		},
		undefined,
		{ timeout: 10_000 },
	)
	await page.screenshot({
		path: join(outputDir, `${name}-full.png`),
		animations: 'disabled',
	})
	// 恢复 1440×900。
	await app.evaluate(({ BrowserWindow }) => {
		BrowserWindow.getAllWindows()[0].setContentSize(1440, 900)
	})
}

type StyleListEntry = {
	id: string
	status: string
	steps: Record<string, { state: string }>
}

/** styleLibrary.list 的返回值窄化：IPC 边界的一次性类型守卫。 */
function listStyles(list: unknown): StyleListEntry[] {
	if (!list || typeof list !== 'object' || !('styles' in list)) return []
	const { styles } = list
	if (!Array.isArray(styles)) return []
	return styles.filter(
		(entry): entry is StyleListEntry =>
			!!entry && typeof entry === 'object' && 'id' in entry,
	)
}

for (const theme of ['dark', 'light'] as const) {
	test(`画风库截图（${theme}）`, async () => {
		test.setTimeout(420_000)
		// delayMs=100ms/行 把分析各步撑到十秒级，分析中窗口足够宽；截图用状态轮询对齐。
		const { app, page, root } = await launchApp(theme, 100)
		try {
			// 第一个画风跑完分析到 review（样本待确认），第二个停在分析中。
			const reviewId = await seedStyle(page, root, '柚子社')
			// 等 review：三步 done 且有 pending 样本。直接轮询 IPC 快照。
			await expect
				.poll(
					async () => {
						const list = await page.evaluate(
							() => window.novelive.call('styleLibrary.list', {}).promise,
						)
						const style = (
							list as {
								styles: {
									id: string
									status: string
									steps: Record<string, { state: string }>
								}[]
							}
						).styles.find((entry) => entry.id === reviewId)
						return style
							? Object.values(style.steps).every(
									(step) => step.state === 'done',
								)
							: false
					},
					{ timeout: 120_000, intervals: [500] },
				)
				.toBe(true)

			// 列表页：一个 review（三步完成、样本待确认）+ 一个分析中。
			const analyzingId = await seedStyle(page, root, '新海诚动画')
			await page.evaluate((hash) => {
				location.hash = hash
			}, '#/styles')
			// 分析中行要等它真的在跑（第一个还在 review）。running 窗口只有样本步
			// 几秒——抢在窗口关上前先进详情截「分析中」，再回头截列表/对话框。
			await expect
				.poll(
					async () => {
						const list = await page.evaluate(
							() => window.novelive.call('styleLibrary.list', {}).promise,
						)
						const styles = listStyles(list)
						const style = styles.find((entry) => entry.id === analyzingId)
						return style?.status
					},
					{ timeout: 30_000, intervals: [300] },
				)
				.toBe('analyzing')

			// 分析中详情：第二个画风的详情页（样本步在跑）。
			await page.evaluate((hash) => {
				location.hash = hash
			}, `#/styles/${analyzingId}`)
			await expect(page.getByTestId('style-detail')).toBeVisible()
			// 等某一步 running 再截——进度条/Stepper 的进行中状态可见。
			await expect
				.poll(
					async () =>
						page
							.locator('[data-testid^="style-step-"][data-state="running"]')
							.count(),
					{ timeout: 60_000, intervals: [200] },
				)
				.toBeGreaterThan(0)
			await shotDetail(app, page, `detail-analysis-${theme}`)

			// 列表页：review（三步完成、样本待确认）+ 分析中两状态同框。
			await page.evaluate((hash) => {
				location.hash = hash
			}, '#/styles')
			await expect(page.getByTestId(`style-row-${reviewId}`)).toBeVisible()
			await expect(page.getByTestId(`style-row-${analyzingId}`)).toBeVisible()
			await shot(page, `list-${theme}`)

			// 新建对话框。
			await page.getByTestId('style-create-open').click()
			await expect(page.getByTestId('style-create-dialog')).toBeVisible()
			await shot(page, `create-dialog-${theme}`)
			await page.keyboard.press('Escape')

			// review 详情：两栏描述 + 带来源标记的样本 + 试画区（空记录）。
			await page.evaluate((hash) => {
				location.hash = hash
			}, `#/styles/${reviewId}`)
			await expect(page.getByTestId('style-detail')).toBeVisible()
			await expect(page.getByTestId('style-sample-confirm')).toBeVisible({
				timeout: 60_000,
			})
			await expect(
				page.getByTestId('style-generated-description'),
			).toBeVisible()
			await expect(page.getByTestId('style-tab-trial')).toBeVisible()
			await expect(page.getByTestId('style-status')).toHaveAttribute(
				'data-status',
				'review',
			)
			await expect(page.getByTestId('style-status')).toContainText('待确认')
			await expect(
				page.getByTestId('style-status').locator('svg.lucide-loader-circle'),
			).toHaveCount(0)
			// 等图片加载完再截（blob URL 经 readFile 逐张出）。
			await expect
				.poll(() =>
					page
						.getByTestId('style-detail')
						.locator('img')
						.evaluateAll((images) =>
							images.every(
								(image) =>
									image instanceof HTMLImageElement &&
									image.complete &&
									image.naturalWidth > 0,
							),
						),
				)
				.toBe(true)
			await shotDetail(app, page, `detail-review-${theme}`)

			// 确认样本 → 确认入库 → AI 想一张并试画一次 → ready 详情（含试画历史）。
			await page.getByTestId('style-sample-confirm').click()
			await expect(page.getByTestId('style-confirm-library')).toBeEnabled({
				timeout: 15_000,
			})
			await page.getByTestId('style-confirm-library').click()
			await expect(page.getByTestId('style-status')).toHaveAttribute(
				'data-status',
				'ready',
				{ timeout: 15_000 },
			)
			await page.getByTestId('style-tab-trial').click()
			await expect(page.getByTestId('style-trial-section')).toBeVisible()
			await page.getByTestId('style-trial-suggest').click()
			await expect(page.getByTestId('style-trial-prompt')).toHaveValue(
				/低马尾的少年/,
				{ timeout: 15_000 },
			)
			await page.getByTestId('style-trial-draw').click()
			await expect(
				page
					.getByTestId('style-trial-history')
					.locator('li[data-testid^="style-trial-item-"]'),
			).toHaveCount(1, { timeout: 60_000 })
			await expect
				.poll(() =>
					page
						.getByTestId('style-detail')
						.locator('img')
						.evaluateAll((images) =>
							images.every(
								(image) =>
									image instanceof HTMLImageElement &&
									image.complete &&
									image.naturalWidth > 0,
							),
						),
				)
				.toBe(true)
			await shotDetail(app, page, `detail-ready-${theme}`)
		} finally {
			await app.close().catch(() => {})
			await rm(root, { recursive: true, force: true })
		}
	})
}

for (const theme of ['dark', 'light'] as const) {
	test(`画风库失败态截图（${theme}）`, async () => {
		test.setTimeout(300_000)
		// 磁带第一张样本必败（launchApp 改造）：分析跑到 samples 步 failed，
		// needs_attention 详情——D-06 横幅是简短中文摘要，原始细节收在
		// 「查看失败细节」折叠里（折叠展开态一并截入）。
		const { app, page, root } = await launchApp(theme, 0, {
			failFirstSample: true,
		})
		try {
			const styleId = await seedStyle(page, root, '失败画风')
			await page.evaluate((hash) => {
				location.hash = hash
			}, `#/styles/${styleId}`)
			await expect(page.getByTestId('style-detail')).toBeVisible()
			await expect(page.getByTestId('style-step-samples')).toHaveAttribute(
				'data-state',
				'failed',
				{ timeout: 120_000 },
			)
			await expect(page.getByTestId('style-status')).toHaveAttribute(
				'data-status',
				'needs_attention',
			)
			// 展开「查看失败细节」：Details 内容（按单元名指代、无内部路径）入镜。
			await page.getByTestId('style-failure-details').click()
			await expect(
				page.getByTestId('style-failure-detail-list').locator('li').first(),
			).toBeVisible()
			const rows = await page
				.getByTestId('style-failure-detail-list')
				.locator('li')
				.allTextContents()
			for (const row of rows) expect(row).not.toContain('originals/')
			await shotDetail(app, page, `detail-attention-${theme}`)
		} finally {
			await app.close().catch(() => {})
			await rm(root, { recursive: true, force: true })
		}
	})
}
