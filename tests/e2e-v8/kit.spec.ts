import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type ElectronApplication,
	expect,
	type Page,
	test,
} from '@playwright/test'
import {
	launchV8Electron,
	resizeV8Window,
	setTheme,
	shootMatrix,
	V8_VIEWPORTS,
} from './support/shoot'

/**
 * /__dev/kit 控件画廊：kit 全量原语的行为断言 + S03（无横向溢出、控件
 * 尺寸）+ S04（字体就绪、键盘操作、四语切换、AA 对比度、无内部字段）
 * + 三档×亮暗截图矩阵。
 */

let app: ElectronApplication
let page: Page
let scratchDir = ''

test.beforeAll(async () => {
	scratchDir = await mkdtemp(join(tmpdir(), 'v8-kit-'))
	const launched = await launchV8Electron(
		join(scratchDir, 'profile'),
		join(scratchDir, 'home'),
	)
	app = launched.app
	page = launched.page
	await page.evaluate(() => {
		window.location.hash = '/__dev/kit'
	})
	await expect(page.getByTestId('kit-gallery')).toBeVisible()
})

test.afterAll(async () => {
	await app?.close()
	if (scratchDir) await rm(scratchDir, { recursive: true, force: true })
})

/** 控件的实测外接矩形；wrapper testid 传 selector 取内部真实控件。 */
async function boxOf(testId: string, selector?: string) {
	const host = page.getByTestId(testId)
	const target = selector ? host.locator(selector).first() : host
	const box = await target.boundingBox()
	expect(box, `${testId} 应该有可量布局`).not.toBeNull()
	return box as { x: number; y: number; width: number; height: number }
}

/** 使用 Canvas 2D 将可能半透明的前景色叠加到背景色上，计算真实 sRGB WCAG 对比度。 */
async function wcagContrast(fgCss: string, bgCss: string): Promise<number> {
	return page.evaluate(
		({ fg, bg }) => {
			const canvas = document.createElement('canvas')
			canvas.width = 1
			canvas.height = 1
			const ctx = canvas.getContext('2d')
			if (!ctx) return 0
			const sample = (layers: string[]): [number, number, number] => {
				ctx.clearRect(0, 0, 1, 1)
				for (const color of layers) {
					ctx.fillStyle = color
					ctx.fillRect(0, 0, 1, 1)
				}
				const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
				return [r / 255, g / 255, b / 255]
			}
			const lum = ([r, g, b]: [number, number, number]) => {
				const lin = (v: number) =>
					v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
				return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
			}
			const bgLum = lum(sample([bg]))
			const fgLum = lum(sample([bg, fg]))
			const [hi, lo] = fgLum > bgLum ? [fgLum, bgLum] : [bgLum, fgLum]
			return (hi + 0.05) / (lo + 0.05)
		},
		{ fg: fgCss, bg: bgCss },
	)
}

test.describe.configure({ mode: 'serial' })

test('kit controls: every primitive is interactive', async () => {
	// —— 按钮 ——
	await page.getByTestId('kit-btn-primary').click()
	await expect(page.getByTestId('kit-btn-disabled')).toBeDisabled()
	await expect(page.getByTestId('kit-btn-loading')).toBeVisible()
	await page.getByTestId('kit-ib-md').click()

	// —— 分段选择 ——
	await page.getByTestId('kit-tab-active').click()
	await expect(page.getByTestId('kit-tab-active')).toHaveAttribute(
		'aria-selected',
		'true',
	)
	await expect(page.getByTestId('kit-tab-all')).toHaveAttribute(
		'aria-selected',
		'false',
	)

	// —— 流程轨（M6）：已完成阶段可回看，步骤间为水平 1px 横线、无滑动底色、当前步加粗 ——
	const rail = page.getByTestId('kit-flowrail')
	await rail.getByRole('button', { name: '插图' }).click()
	await expect(page.getByTestId('kit-flow-state')).toContainText('插图')
	const currentStep = rail.locator('[aria-current="step"]')
	await expect(currentStep).toContainText('画风')
	await expect(currentStep).toHaveCSS('font-weight', '700')
	const railCheck = await rail.evaluate((el) => {
		const seps = Array.from(el.querySelectorAll('i')).map((sep) => {
			const r = sep.getBoundingClientRect()
			return { width: r.width, height: r.height }
		})
		const hasSliding = el.querySelector('[data-sliding-indicator]') !== null
		const cur = el.querySelector<HTMLElement>('[aria-current="step"]')
		const curBg = cur ? getComputedStyle(cur).backgroundColor : ''
		return { seps, hasSliding, curBg }
	})
	expect(railCheck.hasSliding).toBe(false)
	expect(railCheck.seps.length).toBeGreaterThanOrEqual(4)
	for (const sep of railCheck.seps) {
		expect(Math.round(sep.height)).toBe(1)
		expect(sep.width).toBeGreaterThan(10)
	}
	expect(railCheck.curBg).toMatch(/rgba?\(0,\s*0,\s*0,\s*0\)|transparent/)
	// —— 步骤条：点击已走过的步骤回退 ——
	const stepper = page.getByTestId('kit-stepper')
	await stepper.getByRole('button', { name: /整理目录/ }).click()
	await expect(stepper.locator('[aria-current="step"]')).toContainText(
		'整理目录',
	)

	// —— 表单输入 ——
	const title = page.getByTestId('kit-field-title').locator('input')
	await title.fill('雾港来信 · 修订稿')
	await expect(title).toHaveValue('雾港来信 · 修订稿')

	const preset = page.getByTestId('kit-field-preset').locator('select')
	await preset.selectOption('condensed')
	await expect(preset).toHaveValue('condensed')

	const resolution = page.getByTestId('kit-field-resolution').locator('select')
	await resolution.selectOption('4k')
	await expect(resolution).toHaveValue('4k')

	const synopsis = page.getByTestId('kit-field-synopsis').locator('textarea')
	await synopsis.fill('删减旁支回忆段落，主线提前进入第二章。')
	await expect(synopsis).toHaveValue('删减旁支回忆段落，主线提前进入第二章。')

	const concurrency = page.getByTestId('kit-field-concurrency').locator('input')
	await concurrency.fill('5')
	await expect(concurrency).toHaveValue('5')
	// 越界值失焦时按 max=8 钳制
	await concurrency.fill('99')
	await concurrency.press('Tab')
	await expect(concurrency).toHaveValue('8')

	const density = page.getByTestId('kit-field-density').locator('input')
	await density.focus()
	await density.press('ArrowRight')
	await expect(density).toHaveValue('66')

	const accent = page.getByTestId('kit-field-accent').locator('input')
	await accent.evaluate((el) => {
		const input = el as HTMLInputElement
		const setter = Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			'value',
		)?.set
		setter?.call(input, '#a94432')
		input.dispatchEvent(new Event('input', { bubbles: true }))
	})
	await expect(accent).toHaveValue('#a94432')

	const autoplay = page.getByTestId('kit-toggle-autoplay')
	await expect(autoplay).toHaveAttribute('aria-checked', 'true')
	await autoplay.click()
	await expect(autoplay).toHaveAttribute('aria-checked', 'false')

	const checks = page.getByTestId('kit-field-checks')
	const fidelity = checks.getByRole('checkbox', { name: '忠实度检查' })
	await expect(fidelity).toBeChecked()
	await fidelity.click()
	await expect(fidelity).not.toBeChecked()
	const review = checks.getByRole('checkbox', { name: '文风审稿' })
	await review.click()
	await expect(review).toBeChecked()

	const proofread = page.getByTestId('kit-field-proofread')

	const digest = proofread.getByRole('tab', { name: '摘要浏览' })
	await expect(digest).toHaveAttribute('aria-selected', 'false')
	await digest.click()
	await expect(digest).toHaveAttribute('aria-selected', 'true')
	await expect(digest).toBeFocused()
	await digest.press('ArrowLeft')
	await expect(digest).toHaveAttribute('aria-selected', 'false')
	await page.keyboard.press('ArrowRight')
	await expect(digest).toBeFocused()
	await expect(digest).toHaveAttribute('aria-selected', 'true')

	const secret = page.getByTestId('kit-field-secret').locator('input')
	await secret.fill('sk-demo-0001')
	await expect(secret).toHaveValue('sk-demo-0001')

	// —— 文件拖入（走隐藏 input[type=file] 的真实选择路径） ——
	const fileInput = page.getByTestId('kit-filedrop').locator('input[type=file]')
	await fileInput.setInputFiles([
		{
			name: '第一卷.txt',
			mimeType: 'text/plain',
			buffer: Buffer.from('第一章'),
		},
		{
			name: '第二卷.txt',
			mimeType: 'text/plain',
			buffer: Buffer.from('第二章'),
		},
	])
	await expect(page.getByTestId('kit-files-state')).toContainText('2')
	await expect(page.getByTestId('kit-files-state')).toContainText('第一卷.txt')

	// —— 跟随全局 / 本作自定（SegmentedTabs，跟随页签名带全局值） ——
	const pace = page.getByTestId('kit-follow-global')
	await pace.getByRole('tab', { name: '本作自定' }).click()
	await expect(pace.locator('select')).toBeVisible()
	await pace.locator('select').selectOption('rush')
	await pace.getByRole('tab', { name: /跟随全局/ }).click()
	await expect(pace.locator('select')).toHaveCount(0)
	// —— Collapse（根节点 aria-hidden/data-open 在 Collapse 容器上，p 是它的孙子） ——
	const collapse = page.getByTestId('kit-collapse-body').locator('xpath=../..')
	await expect(collapse).toHaveAttribute('aria-hidden', 'true')
	await page.getByTestId('kit-collapse-toggle').click()
	await expect(collapse).toHaveAttribute('aria-hidden', 'false')
	await page.getByTestId('kit-collapse-toggle').click()
	await expect(collapse).toHaveAttribute('aria-hidden', 'true')

	// —— ListRow：actions 槽位靠 opacity 显现，量 opacity 而非可见性 ——
	const row = page.getByTestId('kit-row-1')
	// opacity 挂在 .actions 容器上，action 钮是其直接子元素
	const rowActions = row.getByTestId('kit-row-action-1').locator('xpath=..')
	await expect(rowActions).toHaveCSS('opacity', '0')
	await row.hover()
	await expect(rowActions).toHaveCSS('opacity', '1')
	await page.getByTestId('kit-row-2').click()

	// —— Chip ——
	const chips = page.getByTestId('kit-chips')
	const scene = chips.getByRole('button', { name: '场景' })
	await scene.click()
	await expect(scene).toHaveAttribute('aria-pressed', 'true')

	// 更多操作从锚定浮层选择；执行和取消都要把焦点还回触发按钮。
	const actions = page.getByTestId('kit-actions')
	const popover = page.getByTestId('kit-actions-popover')
	await actions.click()
	await expect(popover).toBeVisible()
	await popover.getByRole('button', { name: '复制预设' }).click()
	await expect(page.getByTestId('kit-action-state')).toContainText('复制预设')
	await expect(popover).toHaveCount(0)
	await expect(actions).toBeFocused()
	await actions.press('Enter')
	await expect(popover).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(popover).toHaveCount(0)
	await expect(actions).toBeFocused()
	await expect(page.getByTestId('kit-action-state')).toContainText('复制预设')

	// —— 内容原语存在性 + minor（「已发布」统一用 circle-check，不再用星形） ——
	await expect(page.getByTestId('kit-status-words')).toContainText('已完成')
	await expect(page.getByTestId('kit-status-tags')).toContainText('渲染失败')
	const publishedTag = page
		.getByTestId('kit-status-tags')
		.locator('span', { hasText: '已发布' })
		.first()
	await expect(publishedTag.locator('svg circle')).toHaveCount(1)
	await expect(publishedTag.locator('svg polygon')).toHaveCount(0)
	await expect(
		page.getByTestId('kit-progress').getByRole('progressbar'),
	).toHaveCount(3)
	await expect(page.getByTestId('kit-empty')).toContainText('暂无通知')
	await expect(page.getByTestId('kit-spinner')).toBeVisible()
})

test('kit S03: no horizontal overflow & control metrics at 3 viewports', async () => {
	for (const viewport of V8_VIEWPORTS) {
		await resizeV8Window(app, page, viewport.width, viewport.height)
		await page.waitForTimeout(120)

		// 无横向溢出：文档层与内部滚动容器都不得超过视口
		const docOverflow = await page.evaluate(
			() => document.documentElement.scrollWidth > window.innerWidth,
		)
		expect(docOverflow, `${viewport.label} 文档层横向溢出`).toBe(false)
		const scrollOverflow = await page
			.locator('[data-scroll-viewport]')
			.first()
			.evaluate((el) => el.scrollWidth > el.clientWidth)
		expect(scrollOverflow, `${viewport.label} 滚动容器横向溢出`).toBe(false)

		const wide = viewport.width >= 1680 && viewport.height >= 960
		const control = wide ? 36 : 34
		const icon = wide ? 34 : 32
		expect((await boxOf('kit-btn-primary')).height).toBe(control)
		expect((await boxOf('kit-btn-sm')).height).toBe(wide ? 30 : 28)
		expect((await boxOf('kit-ib-md')).height).toBe(icon)
		expect((await boxOf('kit-ib-md')).width).toBe(icon)
		expect((await boxOf('kit-ib-header')).height).toBe(control)
		expect((await boxOf('kit-ib-header')).width).toBe(control)
		expect((await boxOf('kit-tabs-demo', '[role="tablist"]')).height).toBe(
			control,
		)
		expect((await boxOf('kit-tab-all')).height).toBe(wide ? 28 : 26)
		await expect(
			page.getByTestId('kit-field-synopsis').locator('textarea'),
		).toHaveCSS('font-size', wide ? '14px' : '13px')

		// Card 自带 24px 内边距
		const cardPadding = await page
			.getByTestId('kit-card')
			.evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingLeft))
		expect(cardPadding).toBe(24)

		expect((await boxOf('kit-row-1')).height).toBeGreaterThanOrEqual(
			wide ? 56 : 52,
		)

		// KvRow 的 label 列固定 88（wrapper 的唯一子元素即行根）
		const kv = page
			.getByTestId('kit-kvrow-specimen')
			.locator(':scope > *')
			.first()
		const kvBox = await kv.boundingBox()
		expect(kvBox?.height).toBeGreaterThanOrEqual(wide ? 48 : 44)
		const labelWidth = await kv.evaluate(
			(el) => el.firstElementChild?.getBoundingClientRect().width ?? 0,
		)
		expect(labelWidth).toBe(88)

		// ExpandableSearch：快捷键展开后宽 240，Escape 还原图标钮
		await page.keyboard.press('Control+k')
		const searchInput = page.getByTestId('kit-search-input')
		await expect(searchInput).toBeVisible()
		const searchWidth = await searchInput.evaluate(
			(el) => el.parentElement?.getBoundingClientRect().width ?? 0,
		)
		expect(searchWidth, `${viewport.label} 搜索展开宽度`).toBe(240)
		await page.keyboard.press('Escape')
		await expect(page.getByTestId('kit-search')).toBeFocused()
	}
})

test('kit S04: fonts, keyboard, 4-language switch, AA contrast, copy hygiene', async () => {
	await resizeV8Window(app, page, 1440, 900)

	// 字体就绪
	const fontStatus = await page.evaluate(() => document.fonts.status)
	expect(fontStatus).toBe('loaded')

	// 键盘 Tab 焦点可见：可聚焦元素应出现焦点环（描边或阴影）
	let focusVisible = false
	for (let i = 0; i < 8 && !focusVisible; i++) {
		await page.keyboard.press('Tab')
		focusVisible = await page.evaluate(() => {
			const el = document.activeElement as HTMLElement | null
			if (!el || el === document.body) return false
			const cs = getComputedStyle(el)
			return (
				(cs.outlineStyle !== 'none' &&
					Number.parseFloat(cs.outlineWidth) > 0) ||
				cs.boxShadow !== 'none'
			)
		})
	}
	expect(focusVisible, '键盘焦点环不可见').toBe(true)

	// 真实图片就绪：品牌标完成加载且拿到自然尺寸
	const brandImg = page.getByTestId('kit-brand-img')
	await expect(brandImg).toBeVisible()
	const brandReady = await brandImg.evaluate((el) => ({
		complete: (el as HTMLImageElement).complete,
		naturalWidth: (el as HTMLImageElement).naturalWidth,
	}))
	expect(brandReady.complete).toBe(true)
	expect(brandReady.naturalWidth).toBeGreaterThan(0)

	// Ctrl+F 同样能开搜索；Escape 关闭并还原触发钮
	await page.keyboard.press('Control+f')
	await expect(page.getByTestId('kit-search-input')).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(page.getByTestId('kit-search')).toBeFocused()

	// 四语即时切换：画廊文案、<html lang> 与 kit 原语的真实 i18n 翻译同步更新
	const langChecks = {
		'zh-CN': {
			title: '控件画廊',
			follow: '跟随全局',
			custom: '本作自定',
			search: '搜索',
			close: '关闭搜索',
			published: '已发布',
			producing: '制作中',
			stage: '插图',
			currentStage: '画风',
		},
		'zh-TW': {
			title: '控制項畫廊',
			follow: '跟隨全局',
			custom: '本作自定',
			search: '搜尋',
			close: '關閉搜尋',
			published: '已發布',
			producing: '製作中',
			stage: '插圖',
			currentStage: '畫風',
		},
		en: {
			title: 'Kit Gallery',
			follow: 'Follow global',
			custom: 'Custom for this work',
			search: 'Search',
			close: 'Close search',
			published: 'Published',
			producing: 'Producing',
			stage: 'Illustrations',
			currentStage: 'Style',
		},
		ja: {
			title: 'キットギャラリー',
			follow: 'グローバルに従う',
			custom: 'この作品でカスタム',
			search: '検索',
			close: '検索を閉じる',
			published: '公開済み',
			producing: '制作中',
			stage: '挿絵',
			currentStage: '画風',
		},
	} as const
	for (const [lang, expected] of Object.entries(langChecks)) {
		await page.getByTestId(`kit-lang-${lang}`).click()
		await expect(page.getByTestId('kit-title')).toHaveText(expected.title)
		expect(await page.evaluate(() => document.documentElement.lang)).toBe(lang)

		// kit 原语走真实 i18n：跟随全局分段、搜索钮、章节状态、流程轨
		const pace = page.getByTestId('kit-follow-global')
		await expect(pace.getByRole('tab', { name: expected.follow })).toBeVisible()
		await expect(pace.getByRole('tab', { name: expected.custom })).toBeVisible()
		const searchTrigger = page.getByTestId('kit-search')
		await expect(searchTrigger).toHaveAttribute('aria-label', expected.search)
		await expect(page.getByTestId('kit-row-1')).toContainText(
			expected.published,
		)
		await expect(page.getByTestId('kit-row-2')).toContainText(
			expected.producing,
		)
		const rail = page.getByTestId('kit-flowrail')
		await expect(rail).toContainText(expected.stage)
		await expect(rail.locator('[aria-current="step"]')).toContainText(
			expected.currentStage,
		)

		// 展开态关闭钮同样来自 kit 翻译；Escape 关闭后焦点回到触发钮
		await searchTrigger.click()
		await expect(page.getByTestId('kit-search-close')).toHaveAttribute(
			'aria-label',
			expected.close,
		)
		await page.keyboard.press('Escape')
		await expect(searchTrigger).toBeFocused()
	}
	// 截图矩阵按简体中文基线拍摄
	await page.getByTestId('kit-lang-zh-CN').click()
	await expect(page.getByTestId('kit-title')).toHaveText('控件画廊')
	for (const theme of ['light', 'dark'] as const) {
		await setTheme(page, theme)
		const ratio = await page.evaluate(() => {
			const note = document.querySelector<HTMLElement>(
				'[data-testid="kit-sunken-note"]',
			)
			const panel = note?.parentElement
			if (!note || !panel || !document.createElement('canvas').getContext('2d'))
				return 0
			const ctx = document.createElement('canvas').getContext('2d')
			if (!ctx) return 0
			const toSrgb = (css: string): [number, number, number] => {
				ctx.fillStyle = '#000000'
				ctx.fillStyle = css
				const normalized = ctx.fillStyle
				const hex = normalized.match(
					/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i,
				)
				if (hex) {
					return [
						Number.parseInt(hex[1] ?? '0', 16) / 255,
						Number.parseInt(hex[2] ?? '0', 16) / 255,
						Number.parseInt(hex[3] ?? '0', 16) / 255,
					]
				}
				const parts = normalized
					.match(/rgba?\(([^)]+)\)/)?.[1]
					?.split(',')
					.map((v) => Number.parseFloat(v) / 255)
				return [parts?.[0] ?? 0, parts?.[1] ?? 0, parts?.[2] ?? 0]
			}
			const lum = ([r, g, b]: [number, number, number]) => {
				const lin = (v: number) =>
					v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
				return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
			}
			const fg = lum(toSrgb(getComputedStyle(note).color))
			const bg = lum(toSrgb(getComputedStyle(panel).backgroundColor))
			const [hi, lo] = fg > bg ? [fg, bg] : [bg, fg]
			return (hi + 0.05) / (lo + 0.05)
		})
		expect(ratio, `${theme} 主题下沉表面小字对比度`).toBeGreaterThanOrEqual(4.5)
	}
	await setTheme(page, 'light')
	const text = await page.getByTestId('kit-gallery').textContent()
	expect(text).toBeTruthy()
	for (const ch of ['{', '}', '[', ']', '"']) {
		expect(text).not.toContain(ch)
	}
	expect(text).not.toMatch(/\b(workId|chapterId|errorCode|failedAttemptId)\b/)
	expect(text).not.toMatch(/\bERR_[A-Z_]+\b/)
	expect(text).not.toMatch(/\b(undefined|NaN)\b/)
	expect(text).not.toMatch(/\b[a-z]+[A-Z][a-zA-Z]+\b/)
})

test('kit screenshot matrix (3 viewports × 2 themes)', async () => {
	const viewport = page.locator('[data-scroll-viewport]').first()
	await viewport.evaluate((el) => {
		el.scrollTop = 0
	})
	await shootMatrix(app, page, 'kit')
	await page
		.getByTestId('kit-sec-content')
		.evaluate((el) => el.scrollIntoView({ block: 'start' }))
	await shootMatrix(app, page, 'kit-content')
})

/* ---------- kit/layout + kit/media(Task 06:标准页 / 三列工作台 / 舞台 / 媒体原语) ---------- */

const TILE_FRAME_CHECKS = [
	{ testId: 'kit-tile-expression', width: 120, height: 120 },
	{ testId: 'kit-tile-portrait', width: 180, height: 240 },
	{ testId: 'kit-tile-scene', width: 240, height: 135 },
	{ testId: 'kit-tile-look', width: 90, height: 120 },
	{ testId: 'kit-tile-style', width: 120, height: 90 },
	{ testId: 'kit-tile-redraw', width: 160, height: 120 },
] as const

/** 文档根与指定 ScrollArea 视口都不允许横向溢出。 */
async function expectNoHorizontalOverflow(scrollTestId: string) {
	const { doc, vp } = await page.evaluate((testId) => {
		const el = document.documentElement
		const vpEl = document.querySelector<HTMLElement>(
			`[data-testid="${testId}"]`,
		)
		return {
			doc: el.scrollWidth - el.clientWidth,
			vp: vpEl ? vpEl.scrollWidth - vpEl.clientWidth : null,
		}
	}, scrollTestId)
	expect(doc).toBeLessThanOrEqual(0)
	if (vp !== null) {
		expect(vp).toBeLessThanOrEqual(0)
	}
}

/** TileGrid 第一行实际列数 = 排在一行的图格框数量。 */
async function gridColumns(gridTestId: string): Promise<number> {
	const boxes = await page
		.getByTestId(gridTestId)
		.locator('[data-tile-frame]')
		.evaluateAll((els) =>
			els.map((el) => {
				const r = el.getBoundingClientRect()
				return { y: Math.round(r.top) }
			}),
		)
	const firstRowY = boxes[0]?.y
	return boxes.filter((b) => b.y === firstRowY).length
}

test('kit T1 standard: page metrics, backlink & fixed tile frames', async () => {
	for (const vp of V8_VIEWPORTS) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await page.getByTestId('kit-view-standard').click()

		// 比较用户看见的标题、正文和右侧主操作，不约束留白来自哪层容器。
		const body = await boxOf('kit-t1-body')
		const title = await boxOf('kit-t1-page', 'h1')
		const action = await boxOf('kit-t1-newlook')
		const wide = vp.width >= 1680 && vp.height >= 960
		expect(body.width).toBe(Math.min(vp.width - 32, 1280))
		const header = await boxOf('kit-t1-page', 'header')
		const scroll = await boxOf('kit-t1-scroll')
		expect((await boxOf('kit-t1-backlink')).y - header.y).toBe(32)
		expect(scroll.y - (header.y + header.height)).toBe(24)
		expect(Math.abs(2 * body.x + body.width - vp.width)).toBeLessThanOrEqual(1)
		expect(Math.abs(title.x - body.x)).toBeLessThanOrEqual(1)
		expect(
			Math.abs(action.x + action.width - (body.x + body.width)),
		).toBeLessThanOrEqual(1)
		await expectNoHorizontalOverflow('kit-t1-scroll')

		const h1 = page.getByTestId('kit-t1-page').locator('h1')
		await expect(h1).toHaveCSS('font-size', wide ? '32px' : '31px')
		await expect(h1).toHaveCSS('font-weight', '700')
		const back = page.getByTestId('kit-t1-backlink')
		await expect(back).toHaveCSS('font-size', wide ? '13px' : '12px')

		// 图格尺寸不随窗口变化
		for (const t of TILE_FRAME_CHECKS) {
			const box = await boxOf(t.testId, '[data-tile-frame]')
			expect(Math.round(box.width)).toBe(t.width)
			expect(Math.round(box.height)).toBe(t.height)
		}
		const strip = await boxOf('kit-tile-strip', '[data-tile-frame]')
		expect(Math.round(strip.height)).toBe(64)
		const cover = await boxOf('kit-tile-cover', '[data-tile-frame]')
		expect(Math.round(cover.width)).toBe(32)
		const coverNotice = await boxOf(
			'kit-tile-cover-notice',
			'[data-tile-frame]',
		)
		expect(Math.round(coverNotice.width)).toBe(28)
		const avatar = await boxOf('kit-tile-avatar', '[data-tile-frame]')
		expect(Math.round(avatar.width)).toBe(32)
		expect(Math.round(avatar.height)).toBe(32)
		const avatarSm = await boxOf('kit-tile-avatar-sm', '[data-tile-frame]')
		expect(Math.round(avatarSm.width)).toBe(24)
		expect(Math.round(avatarSm.height)).toBe(24)

		// B2：1440 收起演示迁移到 T1 双列 420 右列
		const right1440 = page.getByTestId('kit-pane-right-1440')
		const collapsed1440 = page.getByTestId('kit-collapsed-aside-1440')
		if (vp.width >= 1440) {
			await expect(right1440).toBeVisible()
			await expect(right1440).toHaveAttribute('data-pane-width', '420')
			expect(
				Math.abs((await boxOf('kit-pane-right-1440')).width - 420),
			).toBeLessThanOrEqual(2)
			await expect(collapsed1440).toBeHidden()
		} else {
			await expect(right1440).toBeHidden()
			await expect(collapsed1440).toBeVisible()
		}
	}

	// 标准页不露出调试文字；BackLink 交互通过数据属性验证
	await expect(page.getByTestId('kit-t1-page')).not.toContainText(
		'返回链接未触发',
	)
	const t1Body = page.getByTestId('kit-t1-body')
	await expect(t1Body).toHaveAttribute('data-back-triggered', 'false')
	await page.getByTestId('kit-t1-backlink').click()
	await expect(t1Body).toHaveAttribute('data-back-triggered', 'true')
	// 可选中图格:点击切换选中态
	const selState = page.getByTestId('kit-tile-selected-state')
	const selIdle = await selState.textContent()
	await page.getByTestId('kit-tile-selectable').click()
	await expect(selState).not.toHaveText(selIdle ?? '')
})

test('kit T2 workbench: chrome metrics, scroll isolation & breakpoints', async () => {
	for (const vp of V8_VIEWPORTS) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await page.getByTestId('kit-view-workbench').click()
		await page.getByTestId('kit-t2-tab-workbench').click()

		const wide = vp.width >= 1680 && vp.height >= 960
		expect((await boxOf('kit-t2-header')).height).toBe(64)
		await expect(page.getByTestId('kit-t2-header').locator('h1')).toHaveCSS(
			'font-size',
			wide ? '20px' : '19px',
		)

		// M7：T2 外框 248 侧栏占位存在，且文档根与各列均无横向/纵向溢出
		await expect(page.getByTestId('kit-t2-frame')).toBeVisible()
		expect(
			Math.abs((await boxOf('kit-t2-sidebar')).width - 248),
		).toBeLessThanOrEqual(2)
		const docOverflow = await page.evaluate(
			() => document.documentElement.scrollHeight - window.innerHeight,
		)
		expect(docOverflow).toBeLessThanOrEqual(0)
		await expectNoHorizontalOverflow('kit-pane-main-vp')

		// 1600 断点:右侧栏与收起草签条（收起条与 ReadingColumn 左沿对齐）
		const right1600 = page.getByTestId('kit-pane-right-1600')
		const collapsed = page.getByTestId('kit-collapsed-aside-1600')
		if (vp.width >= 1600) {
			await expect(right1600).toBeVisible()
			await expect(collapsed).toBeHidden()
		} else {
			await expect(right1600).toBeHidden()
			await expect(collapsed).toBeVisible()
			const chipBox = await boxOf('kit-collapsed-aside-1600')
			const readingBox = await boxOf('kit-reading-820')
			expect(Math.abs(chipBox.x - readingBox.x)).toBeLessThanOrEqual(2)
		}
		// 1920 档核验各列宽变体、ReadingColumn 820px 及宽度 token 解析
		if (vp.width === 1920) {
			const leftPane = page.getByTestId('kit-pane-left')
			const mainPane = page.getByTestId('kit-pane-main')
			await expect(leftPane).toHaveAttribute('data-pane-width', '240')
			expect(
				Math.abs((await boxOf('kit-pane-left')).width - 240),
			).toBeLessThanOrEqual(2)
			await expect(right1600).toHaveAttribute('data-pane-width', '300')
			expect(
				Math.abs((await boxOf('kit-pane-right-1600')).width - 300),
			).toBeLessThanOrEqual(2)
			await expect(mainPane).toHaveAttribute('data-pane-width', 'main')

			const reading820 = page.getByTestId('kit-reading-820')
			await expect(reading820).toHaveAttribute('data-reading-width', '820')
			await expect(reading820).toHaveCSS('max-width', '820px')
			const readingBox = await boxOf('kit-reading-820')
			expect(readingBox.width).toBeLessThanOrEqual(820)
			expect(Math.abs(readingBox.width - 820)).toBeLessThanOrEqual(2)

			const resolvedTokens = await page.evaluate(() => {
				const cs = getComputedStyle(document.documentElement)
				const names = [
					'--pane-w-240',
					'--pane-w-260',
					'--pane-w-280',
					'--pane-w-300',
					'--pane-w-320',
					'--pane-w-340',
					'--pane-w-420',
					'--reading-w-720',
					'--reading-w-760',
					'--reading-w-820',
					'--reading-w-880',
					'--board-w',
				] as const
				return Object.fromEntries(
					names.map((name) => [name, cs.getPropertyValue(name).trim()]),
				)
			})
			expect(resolvedTokens).toEqual({
				'--pane-w-240': '240px',
				'--pane-w-260': '260px',
				'--pane-w-280': '280px',
				'--pane-w-300': '300px',
				'--pane-w-320': '320px',
				'--pane-w-340': '340px',
				'--pane-w-420': '420px',
				'--reading-w-720': '720px',
				'--reading-w-760': '760px',
				'--reading-w-820': '820px',
				'--reading-w-880': '880px',
				'--board-w': '1120px',
			})
		}

		// B2：素材出错一屏页右列「怎么处理」（宽 260）在 1280 / 1440 / 1920 三档均显示，且无横向溢出
		await page.getByTestId('kit-t2-tab-errorfit').click()
		const errActions = page.getByTestId('kit-pane-error-actions')
		await expect(errActions).toBeVisible()
		await expect(errActions).toHaveAttribute('data-pane-width', '260')
		expect(
			Math.abs((await boxOf('kit-pane-error-actions')).width - 260),
		).toBeLessThanOrEqual(2)
		const errActionBtn = await boxOf('kit-err-action-1')
		expect(Math.round(errActionBtn.height)).toBe(wide ? 36 : 34)
		expect(errActionBtn.width).toBeGreaterThanOrEqual(200)
		await expect(
			page.getByTestId('kit-err-action-1').locator('svg'),
		).toBeVisible()
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			),
		).toBeLessThanOrEqual(0)
		await page.getByTestId('kit-t2-tab-workbench').click()
	}

	// 1440×900 细节度量
	await resizeV8Window(app, page, 1440, 900)
	await page.getByTestId('kit-view-workbench').click()
	await page.getByTestId('kit-t2-tab-workbench').click()

	const h1 = page.getByTestId('kit-t2-header').locator('h1')
	await expect(h1).toHaveCSS('font-weight', '700')

	const panel = page.getByTestId('kit-t2-panel')
	await expect(panel).toHaveCSS('border-top-left-radius', '20px')
	const panelBox = await panel.boundingBox()
	expect(panelBox).not.toBeNull()
	if (panelBox) {
		const bottomGap = await page.evaluate(() => window.innerHeight)
		expect(Math.round(bottomGap - (panelBox.y + panelBox.height))).toBe(12)
	}

	// 相邻 Pane 之间为 1px 发丝竖线
	await expect(page.getByTestId('kit-pane-main')).toHaveCSS(
		'border-left-width',
		'1px',
	)

	// 滚轮隔离:只滚内容列、滚轮不串区(含底部熔断)
	const leftVp = page.getByTestId('kit-pane-left-vp')
	const mainVp = page.getByTestId('kit-pane-main-vp')
	const leftBox = await leftVp.boundingBox()
	const mainBox = await mainVp.boundingBox()
	expect(leftBox && mainBox).toBeTruthy()
	if (!leftBox || !mainBox) {
		return
	}
	const leftVpTop0 = await leftVp.evaluate((el) => el.scrollTop)
	expect(leftVpTop0).toBe(0)

	await page.mouse.move(leftBox.x + leftBox.width / 2, leftBox.y + 150)
	await page.mouse.wheel(0, 500)
	await expect
		.poll(() => leftVp.evaluate((el) => el.scrollTop))
		.toBeGreaterThan(0)
	expect(await mainVp.evaluate((el) => el.scrollTop)).toBe(0)
	expect(await page.evaluate(() => document.documentElement.scrollTop)).toBe(0)
	await expect(leftVp).toHaveAttribute('data-fade-top', 'true')
	// OverlayScrollbar: 滚动时轨道与滑块激活，拖拽滑块可改变 scrollTop
	const leftTrack = page
		.getByTestId('kit-pane-left')
		.locator('[data-overlay-scrollbar]')
	const leftThumb = leftTrack.locator('[data-overlay-thumb]')
	await expect(leftTrack).toHaveCount(1)
	await expect(leftThumb).toHaveCount(1)
	await expect(leftTrack).toHaveAttribute('data-active', 'true')
	await expect(leftTrack).toHaveCSS('opacity', '1')
	const thumbBox = await leftThumb.boundingBox()
	expect(thumbBox).not.toBeNull()
	expect(thumbBox?.height ?? 0).toBeGreaterThan(0)
	if (thumbBox) {
		const { beforeTop, maxScroll } = await leftVp.evaluate((el) => ({
			beforeTop: el.scrollTop,
			maxScroll: Math.max(0, el.scrollHeight - el.clientHeight),
		}))
		const dragDelta = beforeTop < maxScroll / 2 ? 60 : -60
		const thumbX = thumbBox.x + thumbBox.width / 2
		const thumbY = thumbBox.y + thumbBox.height / 2
		await page.mouse.move(thumbX, thumbY)
		await page.mouse.down()
		await expect(leftTrack).toHaveAttribute('data-dragging', 'true')
		await page.mouse.move(thumbX, thumbY + dragDelta, { steps: 6 })
		await page.mouse.up()
		await expect(leftTrack).toHaveAttribute('data-dragging', 'false')
		const afterTop = await leftVp.evaluate((el) => el.scrollTop)
		if (dragDelta > 0) {
			expect(afterTop).toBeGreaterThan(beforeTop)
		} else {
			expect(afterTop).toBeLessThan(beforeTop)
		}
	}

	// 滚到左列底部后继续滚轮:滚轮不串到主列
	await leftVp.evaluate((el) => {
		el.scrollTop = el.scrollHeight
	})
	await page.mouse.wheel(0, 600)
	await page.evaluate(() => {
		const { promise, resolve } = Promise.withResolvers<void>()
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		return promise
	})
	expect(await mainVp.evaluate((el) => el.scrollTop)).toBe(0)

	// 主列独立滚动,左列不受牵连
	const leftAfter = await leftVp.evaluate((el) => el.scrollTop)
	await page.mouse.move(mainBox.x + mainBox.width / 2, mainBox.y + 300)
	await page.mouse.wheel(0, 400)
	await expect
		.poll(() => mainVp.evaluate((el) => el.scrollTop))
		.toBeGreaterThan(0)
	expect(await leftVp.evaluate((el) => el.scrollTop)).toBe(leftAfter)
})

test('kit T2 error-fit: one-screen asset error layout at 1440 & M2 flush spacing at 1920', async () => {
	await resizeV8Window(app, page, 1440, 900)
	await page.getByTestId('kit-view-workbench').click()
	await page.getByTestId('kit-t2-tab-errorfit').click()

	// 一屏放得下:文档根不滚,主列无纵向溢出
	const paneMain = page.getByTestId('kit-pane-error-main')
	const paneBox = await paneMain.boundingBox()
	expect(paneBox).not.toBeNull()
	expect(
		await page.evaluate(
			() => document.documentElement.scrollHeight - window.innerHeight,
		),
	).toBeLessThanOrEqual(0)

	// 剩余空间主图:高度 ≤ 100vh - 360,且整图落在主列裁剪盒内
	const img = await boxOf('kit-zoom-remaining', '[data-zoom-img]')
	expect(img.height).toBeLessThanOrEqual(900 - 360)
	expect(img.y + img.height).toBeLessThanOrEqual(900)
	if (paneBox) {
		expect(img.y + img.height).toBeLessThanOrEqual(
			Math.ceil(paneBox.y + paneBox.height),
		)
	}

	// M2：1920×1080 下 remaining 主图紧贴上方错误横幅、说明紧跟图下方，上下均无大空带
	await resizeV8Window(app, page, 1920, 1080)
	const banner1920 = await boxOf('kit-err-banner')
	const img1920 = await boxOf('kit-zoom-remaining', '[data-zoom-img]')
	const usage1920 = await boxOf('kit-err-usage')
	const topGap = img1920.y - (banner1920.y + banner1920.height)
	const bottomGap = usage1920.y - (img1920.y + img1920.height)
	expect(img1920.height).toBeLessThanOrEqual(1080 - 360 + 2)
	expect(topGap).toBeGreaterThanOrEqual(0)
	expect(topGap).toBeLessThanOrEqual(32)
	expect(bottomGap).toBeGreaterThanOrEqual(0)
	expect(bottomGap).toBeLessThanOrEqual(32)
})

test('kit T3 stage shell: contained preview & fullscreen overlay', async () => {
	await resizeV8Window(app, page, 1440, 900)
	await page.getByTestId('kit-view-workbench').click()
	await page.getByTestId('kit-t2-tab-stage').click()

	const contained = page.getByTestId('kit-stage-contained')
	await expect(contained).toBeVisible()
	await expect(contained).toHaveCSS('position', 'relative')

	await page.getByTestId('kit-stage-open').click()
	const full = page.getByTestId('kit-stage-fullscreen')
	await expect(full).toBeVisible()
	await expect(full).toHaveCSS('position', 'fixed')
	const box = await full.boundingBox()
	expect(box).not.toBeNull()
	if (box) {
		expect(box.x).toBe(0)
		expect(box.y).toBe(0)
		expect(Math.round(box.width)).toBe(1440)
		expect(Math.round(box.height)).toBe(900)
	}

	// Esc 关闭后重新打开,再用关闭按钮退出
	await page.keyboard.press('Escape')
	await expect(full).toBeHidden()
	await page.getByTestId('kit-stage-open').click()
	await expect(full).toBeVisible()
	await page.getByTestId('kit-stage-close').click()
	await expect(full).toBeHidden()
})

test('kit media: tile actions, zoom caps & lightbox, avatars & covers', async () => {
	await resizeV8Window(app, page, 1440, 900)
	await page.getByTestId('kit-view-standard').click()

	// TileActions:默认隐藏、悬停与键盘聚焦时浮现
	const actions = page.getByTestId('kit-tile-actions-demo')
	await expect(actions).toHaveCSS('opacity', '0')
	const tile = page.getByTestId('kit-tile-expression')
	const tileBox = await tile.boundingBox()
	expect(tileBox).not.toBeNull()
	if (tileBox) {
		await page.mouse.move(
			tileBox.x + tileBox.width / 2,
			tileBox.y + tileBox.height / 2,
		)
	}
	await expect(actions).toHaveCSS('opacity', '1')
	await page.mouse.move(5, 5)
	await expect(actions).toHaveCSS('opacity', '0')
	await page.getByTestId('kit-tile-action-replace').focus()
	await expect(actions).toHaveCSS('opacity', '1')
	const actionState = page.getByTestId('kit-tile-action-state')
	const actionIdle = await actionState.textContent()
	await page.getByTestId('kit-tile-action-replace').click()
	await expect(actionState).not.toHaveText(actionIdle ?? '')

	// ZoomImage:contain 适配 + 各 cap 高度上限
	for (const t of [
		{ testId: 'kit-zoom-default', max: Math.min(420, 0.45 * 900) },
		{ testId: 'kit-zoom-location', max: Math.min(360, 0.4 * 900) },
	]) {
		const img = await boxOf(t.testId, '[data-zoom-img]')
		expect(img.height).toBeLessThanOrEqual(t.max)
		await expect(
			page.getByTestId(t.testId).locator('[data-zoom-img]'),
		).toHaveCSS('object-fit', 'contain')
	}

	// zoomable 点击放大:灯箱打开、Esc 关闭
	await page.getByTestId('kit-zoom-default').locator('button').click()
	const dialog = page.getByRole('dialog')
	await expect(dialog).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(dialog).toBeHidden()

	// 全部 J 组职能头像:图片已加载、正圆裁剪
	for (const role of [
		'producer',
		'archivist',
		'writer',
		'reviewer',
		'director',
		'painter',
		'art_supervisor',
	]) {
		const avatar = page.getByTestId(`kit-role-avatar-${role}`)
		const img = avatar.locator('img')
		await expect(img).toHaveJSProperty('complete', true)
		expect(
			await img.evaluate((el) => (el as HTMLImageElement).naturalWidth),
		).toBeGreaterThan(0)
		const box = await img.boundingBox()
		expect(box).not.toBeNull()
		if (box) {
			const radius = await img.evaluate((el) =>
				Number.parseFloat(getComputedStyle(el).borderTopLeftRadius),
			)
			expect(radius).toBeGreaterThanOrEqual(box.width / 2)
		}
	}

	// 作品封面:sm 与 notice 固定尺寸、fill 填充卡片
	const smImg = page.getByTestId('kit-workcover-sm')
	const smBox = await smImg.locator('xpath=..').boundingBox()
	expect(smBox && Math.round(smBox.width)).toBe(32)
	const noticeImg = page.getByTestId('kit-workcover-notice')
	const noticeBox = await noticeImg.locator('xpath=..').boundingBox()
	expect(noticeBox && Math.round(noticeBox.width)).toBe(28)
	const fillBox = await page.getByTestId('kit-workcover-fill').boundingBox()
	expect(fillBox).not.toBeNull()
	if (fillBox) {
		expect(Math.round(fillBox.width)).toBe(180)
		expect(Math.round(fillBox.height)).toBe(240)
	}
})

test('kit media grid: columns grow with viewport, frames stay fixed', async () => {
	let cols1280 = 0
	let cols1440 = 0
	let cols1920 = 0
	for (const vp of V8_VIEWPORTS) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await page.getByTestId('kit-view-workbench').click()
		const expr = await gridColumns('kit-pane-grid-expr')
		const scene = await gridColumns('kit-pane-grid-scene')
		// 列数随窗口变宽不减少;同档下两格网列数关系成立
		if (vp.width === 1280) {
			cols1280 = expr
			expect(scene).toBeLessThanOrEqual(expr)
		} else if (vp.width === 1440) {
			cols1440 = expr
		} else {
			cols1920 = expr
		}
		// 图格尺寸恒定
		const frame = await boxOf('kit-pane-scene-harbor', '[data-tile-frame]')
		expect(Math.round(frame.width)).toBe(240)
		expect(Math.round(frame.height)).toBe(135)
	}
	expect(cols1440).toBeGreaterThan(cols1280)
	expect(cols1920).toBeGreaterThan(cols1440)
})

test('kit view matrices (standard / workbench / error-fit)', async () => {
	await page.getByTestId('kit-view-standard').click()
	await page.getByTestId('kit-t1-scroll').evaluate((el) => {
		el.scrollTop = 0
	})
	await shootMatrix(app, page, 'kit-standard')

	await page.getByTestId('kit-view-workbench').click()
	await page.getByTestId('kit-t2-tab-workbench').click()
	for (const vp of ['kit-pane-left-vp', 'kit-pane-main-vp']) {
		await page.getByTestId(vp).evaluate((el) => {
			el.scrollTop = 0
		})
	}
	await shootMatrix(app, page, 'kit-workbench')

	await page.getByTestId('kit-t2-tab-errorfit').click()
	await shootMatrix(app, page, 'kit-error-fit')

	await page.getByTestId('kit-view-controls').click()
})

/* ---------- kit/data + kit/feedback + kit/compare + kit/chat (Task 07 组合原语) ---------- */

/** 采样任意 CSS 颜色（含 oklch）到 0..255 sRGB + alpha，并读 backdropFilter。 */
async function readSurfacePaint(testId: string) {
	return page.getByTestId(testId).evaluate((el) => {
		const cs = getComputedStyle(el)
		const canvas = document.createElement('canvas')
		canvas.width = 1
		canvas.height = 1
		const ctx = canvas.getContext('2d')
		if (!ctx) {
			return {
				bg: cs.backgroundColor,
				alpha: 0,
				backdropFilter: cs.backdropFilter,
				radius: cs.borderTopLeftRadius,
			}
		}
		ctx.clearRect(0, 0, 1, 1)
		ctx.fillStyle = cs.backgroundColor
		ctx.fillRect(0, 0, 1, 1)
		const [, , , a] = ctx.getImageData(0, 0, 1, 1).data
		return {
			bg: cs.backgroundColor,
			alpha: a / 255,
			backdropFilter: cs.backdropFilter,
			radius: cs.borderTopLeftRadius,
		}
	})
}

test('kit data & feedback: directory, M3 notices, M5 NeedGrid, M7 1280 fit, 500-chapter virtualization & overlays', async () => {
	// M7：1280 宽带外框无横向溢出
	await resizeV8Window(app, page, 1280, 800)
	await page.getByTestId('kit-view-data').click()
	await expect(page.getByTestId('kit-data-page')).toBeVisible()
	await expectNoHorizontalOverflow('kit-data-main-vp')

	// M5：NeedGrid 在 1440 与 1920 下卡片铺满整行，最右卡右沿与下方目录右沿对齐
	for (const vp of [
		{ width: 1440, height: 900 },
		{ width: 1920, height: 1080 },
	] as const) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await expectNoHorizontalOverflow('kit-data-main-vp')
		const align = await page.evaluate(() => {
			const grid = document.querySelector<HTMLElement>(
				'[data-testid="kit-need-grid"]',
			)
			const nav = document.querySelector<HTMLElement>(
				'[data-testid="kit-chapter-nav"]',
			)
			if (!grid || !nav) return null
			const cards = Array.from(
				grid.lastElementChild?.children ?? [],
			) as HTMLElement[]
			if (cards.length === 0) return null
			const maxCardRight = Math.max(
				...cards.map((c) => c.getBoundingClientRect().right),
			)
			return {
				cardRight: maxCardRight,
				navRight: nav.getBoundingClientRect().right,
			}
		})
		expect(align).not.toBeNull()
		if (align) {
			expect(
				Math.abs(align.cardRight - align.navRight),
				`${vp.width} NeedGrid 右沿对齐下方目录`,
			).toBeLessThanOrEqual(4)
		}
	}

	await resizeV8Window(app, page, 1440, 900)

	// VolumeList：切换激活卷并展开嵌套作品
	const volList = page.getByTestId('kit-volume-list')
	await expect(volList).toBeVisible()
	const vol2Btn = volList.getByRole('button', { name: /第二卷/ })
	await vol2Btn.click()
	await expect(vol2Btn).toHaveAttribute('aria-current', 'true')
	await expect(volList).toContainText('分场初稿')

	// NeedGrid：3 张「需要你」卡片可交互
	const needGrid = page.getByTestId('kit-need-grid')
	await expect(needGrid).toBeVisible()
	await needGrid.getByText('确认林雾灯塔回眸候选图').click()
	await expect(page.getByTestId('kit-need-state')).toContainText(
		'确认林雾灯塔回眸候选图',
	)

	// ChapterNav：默认非多选态（无复选框）；点选第 02 章展开其场次
	const nav = page.getByTestId('kit-chapter-nav')
	await expect(nav.locator('input[type="checkbox"]')).toHaveCount(0)
	// 唯一卷章场目录原语校验: kit/data 仅导出 ChapterNav 一个章目录组件，普通与 500 章视图均经其渲染
	const dataIndexSrc = await readFile(
		new URL('../../packages/ui/src/kit/data/index.ts', import.meta.url),
		'utf8',
	)
	const runtimeExports = Array.from(
		dataIndexSrc.matchAll(/export\s*\{([^}]+)\}/g),
	)
		.flatMap((m) => (m[1] ?? '').split(','))
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && !s.startsWith('type '))
	expect(runtimeExports).toContain('ChapterNav')
	const chapterDirExports = runtimeExports.filter((name) =>
		/Chapter|Directory|Toc|SceneNav|Outline/i.test(name),
	)
	expect(chapterDirExports).toEqual(['ChapterNav'])
	await expect(nav.locator('[data-virtualized="false"]')).toHaveAttribute(
		'data-total-chapters',
		'5',
	)
	await nav
		.locator('[data-chapter-id="ch-2"] button', { hasText: '夜航船票' })
		.click()
	await expect(nav.locator('[data-scene-id="sc-2-1"]')).toBeVisible()
	// ChapterNav 行尾操作槽: 悬停触发拆分章节与切换「不参与改编」
	const ch1Row = nav.locator('[data-chapter-id="ch-1"]')
	await expect(ch1Row).not.toHaveAttribute('data-excluded', 'true')
	await expect(nav.locator('[data-chapter-id="ch-3"]')).toHaveAttribute(
		'data-excluded',
		'true',
	)
	await ch1Row.hover()
	await ch1Row.getByRole('button', { name: '拆分章节' }).click()
	await expect(
		page.getByRole('status').filter({ hasText: '已保存第一卷章节排期与批注' }),
	).toBeVisible()
	await ch1Row.hover()
	await ch1Row.getByRole('button', { name: '切换是否参与改编' }).click()
	await expect(ch1Row).toHaveAttribute('data-excluded', 'true')
	await expect(ch1Row).toContainText('不参与改编')
	await ch1Row.hover()
	await ch1Row.getByRole('button', { name: '切换是否参与改编' }).click()
	await expect(ch1Row).not.toHaveAttribute('data-excluded', 'true')

	// minor：ChapterNav 弱化文字（「不参与改编」与选中场次元信息）亮暗对比度均 ≥ 4.5:1
	for (const theme of ['light', 'dark'] as const) {
		await setTheme(page, theme)
		await expect
			.poll(
				async () => {
					const colors = await page.evaluate(() => {
						const navEl = document.querySelector<HTMLElement>(
							'[data-testid="kit-chapter-nav"]',
						)
						const paneEl = document.querySelector<HTMLElement>(
							'[data-testid="kit-data-main"]',
						)
						const excludedTitle = navEl?.querySelector<HTMLElement>(
							'[data-chapter-id="ch-3"] button span:nth-of-type(2)',
						)
						const activeScene = navEl?.querySelector<HTMLElement>(
							'[data-scene-id="sc-2-1"]',
						)
						const sceneMeta =
							activeScene?.querySelector<HTMLElement>('span:last-of-type')
						const paneBg = paneEl
							? getComputedStyle(paneEl).backgroundColor
							: ''
						const sceneBg = activeScene
							? getComputedStyle(activeScene).backgroundColor
							: paneBg
						return {
							paneBg,
							excludedColor: excludedTitle
								? getComputedStyle(excludedTitle).color
								: '',
							sceneBg:
								sceneBg === 'rgba(0, 0, 0, 0)' || sceneBg === 'transparent'
									? paneBg
									: sceneBg,
							sceneMetaColor: sceneMeta
								? getComputedStyle(sceneMeta).color
								: '',
						}
					})
					return Math.min(
						await wcagContrast(colors.excludedColor, colors.paneBg),
						await wcagContrast(colors.sceneMetaColor, colors.sceneBg),
					)
				},
				{ message: `${theme} ChapterNav 弱化文字对比度` },
			)
			.toBeGreaterThanOrEqual(4.5)
	}
	await setTheme(page, 'light')

	// 切换到批量选择态验证 SelectionToolbar，然后还原回默认非多选态
	await page.getByTestId('kit-chapter-select-toggle').click()
	await nav.locator('[data-chapter-id="ch-1"] label').first().click()
	await nav.locator('[data-chapter-id="ch-2"] label').first().click()
	const batchBar = page.getByTestId('kit-selection-batch')
	await expect(batchBar).toBeVisible()
	await expect(batchBar).toContainText('2')
	await batchBar.getByRole('button', { name: '取消' }).click()
	await expect(batchBar).toBeHidden()
	await page.getByTestId('kit-chapter-select-toggle').click()
	await expect(nav.locator('input[type="checkbox"]')).toHaveCount(0)

	// Floating SelectionToolbar：触发打开与关闭
	await page.getByTestId('kit-selection-floating-trigger').click()
	const floatingBar = page.getByTestId('kit-selection-floating')
	await expect(floatingBar).toBeVisible()
	await floatingBar.getByRole('button', { name: '收起' }).click()
	await expect(floatingBar).toBeHidden()

	// SortableList：聚焦手柄后 Alt+ArrowDown 重排并反映在顺序读数上
	const order = page.getByTestId('kit-sortable-order')
	await expect(order).toHaveText('01 → 02 → 03 → 04')
	const firstHandle = page
		.getByTestId('kit-sortable-list')
		.locator('button')
		.first()
	await firstHandle.focus()
	await page.keyboard.press('Alt+ArrowDown')
	await expect(order).toHaveText('02 → 01 → 03 → 04')
	// SortableList: 真实指针拖动触发拖拽态、邻项 --shift-y 让位与落点线，松手提交新顺序
	const sortableList = page.getByTestId('kit-sortable-list')
	await sortableList.scrollIntoViewIfNeeded()
	const dragHandle = sortableList.locator('[data-sortable-handle="sort-2"]')
	const targetItem = sortableList.locator('[data-sortable-item="sort-3"]')
	const handleBox = await dragHandle.boundingBox()
	const targetBox = await targetItem.boundingBox()
	expect(handleBox && targetBox).toBeTruthy()
	if (handleBox && targetBox) {
		const startX = handleBox.x + handleBox.width / 2
		const startY = handleBox.y + handleBox.height / 2
		const endY = targetBox.y + targetBox.height * 0.75
		await page.mouse.move(startX, startY)
		await page.mouse.down()
		await page.mouse.move(startX, endY, { steps: 10 })
		await expect(sortableList).toHaveAttribute('data-sorting', 'true')
		await expect(
			sortableList.locator('[data-sortable-item="sort-2"]'),
		).toHaveAttribute('data-dragging', 'true')
		const siblingShift = await sortableList
			.locator('[data-sortable-item="sort-1"]')
			.evaluate((el) =>
				Number.parseFloat(
					(el as HTMLElement).style.getPropertyValue('--shift-y'),
				),
			)
		expect(siblingShift).toBeLessThan(0)
		await expect(
			sortableList.locator('[data-drop-position="after"]'),
		).toBeVisible()
		await page.mouse.up()
		await expect(sortableList).toHaveAttribute('data-sorting', 'false')
		await expect(order).toHaveText('01 → 03 → 02 → 04')
	}

	// Citation：点击原文出处引用触发跳转反馈
	await page.getByTestId('kit-citation').click()
	await expect(page.getByTestId('kit-citation-state')).toContainText(
		'第 1 次跳转',
	)

	// 500 章虚拟滚动：窗口化 DOM 行数远小于 500，滚到中段与末章时对应章进入 DOM
	await page.getByTestId('kit-data-tab-scale500').click()
	const scaleNav = page.getByTestId('kit-chapternav-500')
	await expect(scaleNav).toBeVisible()
	await expect(scaleNav.locator('[data-virtualized="true"]')).toHaveAttribute(
		'data-total-chapters',
		'500',
	)
	const initialRows = await scaleNav.locator('[data-chapter-id]').count()
	expect(initialRows).toBeGreaterThan(0)
	expect(initialRows).toBeLessThan(100)

	const scaleViewport = scaleNav.locator('[data-scroll-viewport]').first()
	await scaleViewport.evaluate((el) => {
		el.scrollTop = Math.round(el.scrollHeight * 0.5)
	})
	await expect
		.poll(async () =>
			scaleNav.locator('[data-chapter-id]').evaluateAll((els) =>
				els.some((el) => {
					const num = Number(
						(el.getAttribute('data-chapter-id') ?? '').replace('s-ch-', ''),
					)
					return num >= 200 && num <= 320
				}),
			),
		)
		.toBe(true)
	const midRows = await scaleNav.locator('[data-chapter-id]').count()
	expect(midRows).toBeGreaterThan(0)
	expect(midRows).toBeLessThan(100)

	await scaleViewport.evaluate((el) => {
		el.scrollTop = el.scrollHeight
	})
	await expect(scaleNav.locator('[data-chapter-id="s-ch-500"]')).toBeVisible()
	const endRows = await scaleNav.locator('[data-chapter-id]').count()
	expect(endRows).toBeLessThan(100)

	await page.getByTestId('kit-data-tab-directory').click()

	// M3 Popover（铃铛通知）：380px 宽、≤70vh、实底不透明、按作品分组、28 封面/组头/透明行 ≥44、
	// 组间 hairline、已处理折叠区、页头关闭钮、底部居中「全部标为已读」、暗色下层级不反
	await page.getByTestId('kit-popover-trigger').click()
	const popover = page.getByTestId('kit-popover-notifications')
	await expect(popover).toBeVisible()
	const popBox = await boxOf('kit-popover-notifications')
	const triggerBox = await boxOf('kit-popover-trigger')
	const viewportSize = await page.evaluate(() => ({
		width: window.innerWidth,
		height: window.innerHeight,
	}))
	const anchoredBelow = popBox.y >= triggerBox.y + triggerBox.height - 2
	const anchoredAbove = popBox.y + popBox.height <= triggerBox.y + 2
	expect(anchoredBelow || anchoredAbove).toBe(true)
	expect(popBox.x).toBeGreaterThanOrEqual(0)
	expect(popBox.y).toBeGreaterThanOrEqual(0)
	expect(popBox.x + popBox.width).toBeLessThanOrEqual(viewportSize.width)
	expect(popBox.y + popBox.height).toBeLessThanOrEqual(viewportSize.height)
	expect(Math.abs(popBox.width - 380)).toBeLessThanOrEqual(2)
	expect(popBox.height).toBeLessThanOrEqual(900 * 0.7 + 2)
	await expect(popover).toHaveCSS('border-radius', '16px')
	const body = await boxOf(
		'kit-popover-notifications',
		'[data-scroll-viewport]',
	)
	expect(body.x - popBox.x).toBe(17) // 16px 正文内边距与 1px 外框
	expect(popBox.x + popBox.width - (body.x + body.width)).toBe(17)
	const popPaint = await readSurfacePaint('kit-popover-notifications')
	expect(popPaint.alpha).toBe(1)
	expect(popPaint.backdropFilter).toBe('none')

	const group1 = page.getByTestId('kit-notice-group-fogport')
	const group2 = page.getByTestId('kit-notice-group-northshore')
	await expect(group1).toBeVisible()
	await expect(group2).toBeVisible()
	await expect(group2).toHaveCSS('border-top-width', '1px')
	const coverWidth = await group1
		.locator('img')
		.first()
		.evaluate((el) => Math.round(el.getBoundingClientRect().width))
	expect(coverWidth).toBe(28)

	const rowN1 = page.getByTestId('kit-notice-row-n1')
	const rowBox = await boxOf('kit-notice-row-n1')
	expect(rowBox.height).toBeGreaterThanOrEqual(44)
	const rowPaint = await readSurfacePaint('kit-notice-row-n1')
	expect(rowPaint.alpha).toBe(0)
	await expect(rowN1).toHaveCSS('border-top-width', '0px')

	// M3-4：悬停可点击通知行时淡底为 --accent-wash（row 有 --dur-press 过渡，用轮询等待终态）
	const accentWash = await page.evaluate(() => {
		const probe = document.createElement('div')
		probe.style.backgroundColor = 'var(--accent-wash)'
		document.body.appendChild(probe)
		const resolved = getComputedStyle(probe).backgroundColor
		probe.remove()
		return resolved
	})
	await rowN1.hover()
	await expect(rowN1).toHaveCSS('background-color', accentWash)
	const hoverPaint = await readSurfacePaint('kit-notice-row-n1')
	expect(hoverPaint.alpha).toBeGreaterThan(0)
	await page.mouse.move(0, 0)

	// 已处理折叠区可展开
	const resolvedDetails = group1.locator('details')
	await expect(resolvedDetails).toHaveCount(1)
	await resolvedDetails.locator('summary').click()
	await expect(page.getByTestId('kit-notice-row-r1')).toBeVisible()
	await resolvedDetails.locator('summary').click()

	// 底部居中「全部标为已读」
	const markReadBox = await boxOf('kit-popover-mark-read')
	expect(
		Math.abs(
			markReadBox.x + markReadBox.width / 2 - (popBox.x + popBox.width / 2),
		),
	).toBeLessThanOrEqual(4)

	// 暗色下浮层不透明且通知行保持透明底，绝不出现比浮层更暗的嵌套卡片
	await setTheme(page, 'dark')
	const darkPopPaint = await readSurfacePaint('kit-popover-notifications')
	const darkRowPaint = await readSurfacePaint('kit-notice-row-n1')
	expect(darkPopPaint.alpha).toBe(1)
	expect(darkRowPaint.alpha).toBe(0)
	await setTheme(page, 'light')

	// 页头关闭按钮可关闭浮层
	const popClose = page.getByTestId('kit-popover-notifications-close')
	await expect(popClose).toBeVisible()
	await popClose.click()
	await expect(popover).toBeHidden()

	// Dialog：打开与 Esc 关闭
	await page.getByTestId('kit-dialog-trigger').click()
	const dialog = page.getByTestId('kit-dialog')
	await expect(dialog).toBeVisible()
	await page.keyboard.press('Escape')
	await expect(dialog).toBeHidden()

	// 同一轮点击后直接命中下层按钮，不让 Playwright 自动等待掩盖透明遮罩。
	await page.emulateMedia({ reducedMotion: 'reduce' })
	try {
		await page.getByTestId('kit-dialog-trigger').click()
		await expect(dialog).toBeVisible()
		const trigger = await boxOf('kit-dialog-trigger')
		const released = await dialog
			.getByRole('button', { name: '先不发布' })
			.evaluate(async (cancel: HTMLButtonElement, rect) => {
				cancel.click()
				await Promise.resolve()
				const hit = document.elementFromPoint(
					rect.x + rect.width / 2,
					rect.y + rect.height / 2,
				)
				return {
					unmounted: !document.querySelector('[data-testid="kit-dialog"]'),
					interactive: Boolean(
						hit?.closest('[data-testid="kit-dialog-trigger"]'),
					),
				}
			}, trigger)
		expect(released).toEqual({ unmounted: true, interactive: true })
	} finally {
		await page.emulateMedia({ reducedMotion: null })
	}

	// Drawer：打开与关闭钮关闭
	await page.getByTestId('kit-drawer-trigger').click()
	const drawer = page.getByTestId('kit-drawer')
	await expect(drawer).toBeVisible()
	await page.getByTestId('kit-drawer-close').click()
	await expect(drawer).toBeHidden()

	// Toast：触发出现
	await page.getByTestId('kit-toast-trigger').click()
	await expect(
		page.getByRole('status').filter({ hasText: '已保存第一卷章节排期与批注' }),
	).toBeVisible()
})

test('kit usage: KPI grid, SeriesChart colors, DataTable sort, ConfirmBar & zero overflow', async () => {
	for (const vp of V8_VIEWPORTS) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await page.getByTestId('kit-view-usage').click()
		await expect(page.getByTestId('kit-usage-page')).toBeVisible()
		await expectNoHorizontalOverflow('kit-usage-scroll')
	}

	await resizeV8Window(app, page, 1440, 900)

	// KpiGrid：5 格指标、不含货币符号、无顶部彩色短横（minor）
	const kpiGrid = page.getByTestId('kit-kpi-grid')
	await expect(kpiGrid.locator(':scope > div')).toHaveCount(5)
	await expect(kpiGrid.locator('[data-c]')).toHaveCount(0)
	const kpiText = (await kpiGrid.textContent()) ?? ''
	expect(kpiText).not.toMatch(/[¥$€]|USD|CNY/)

	// SeriesChart：高度 ~300px，图例色块圆角为 2–3px 方块（不是 6px 正圆），各系列色互异
	const chart = page.getByTestId('kit-series-chart')
	const legendRadii = await chart
		.locator('ul li span[data-c]')
		.evaluateAll((els) =>
			els.map((el) =>
				Number.parseFloat(getComputedStyle(el).borderTopLeftRadius),
			),
		)
	expect(legendRadii.length).toBe(4)
	for (const r of legendRadii) {
		expect(r).toBeGreaterThanOrEqual(2)
		expect(r).toBeLessThanOrEqual(3.5)
	}
	const svgBox = await boxOf('kit-series-chart', 'svg')
	expect(Math.abs(svgBox.height - 300)).toBeLessThanOrEqual(4)
	const seriesColors = await chart.locator('svg rect').evaluateAll((rects) => {
		const canvas = document.createElement('canvas')
		canvas.width = 1
		canvas.height = 1
		const ctx = canvas.getContext('2d')
		if (!ctx) return []
		const out: { r: number; g: number; b: number; key: string }[] = []
		for (const rect of rects.slice(0, 4)) {
			const fill = getComputedStyle(rect).fill
			ctx.clearRect(0, 0, 1, 1)
			ctx.fillStyle = fill
			ctx.fillRect(0, 0, 1, 1)
			const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
			out.push({ r, g, b, key: `${r},${g},${b}` })
		}
		return out
	})
	expect(seriesColors.length).toBe(4)
	expect(new Set(seriesColors.map((c) => c.key)).size).toBe(4)
	for (const c of seriesColors) {
		expect(c.r === c.g && c.g === c.b).toBe(false)
	}

	// 切换堆叠柱与折线形态不报错
	await page.getByTestId('kit-chart-kind-stacked-bar').click()
	await expect(chart.locator('svg rect').first()).toBeVisible()
	await page.getByTestId('kit-chart-kind-line').click()
	await expect(chart.locator('svg polyline').first()).toBeVisible()
	await page.getByTestId('kit-chart-kind-bar').click()

	// DataTable：点击数值列排序，aria-sort 与行序同步切换
	const table = page.getByTestId('kit-data-table')
	const callsTh = table.locator('th', { hasText: '调用次数' })
	const callsBtn = callsTh.locator('button')
	await callsBtn.click()
	await expect(callsTh).toHaveAttribute('aria-sort', 'ascending')
	await expect(table.locator('tbody tr').first()).toContainText('182')
	await callsBtn.click()
	await expect(callsTh).toHaveAttribute('aria-sort', 'descending')
	await expect(table.locator('tbody tr').first()).toContainText('434')

	// Banner 与 ConfirmBar
	await expect(page.getByTestId('kit-banner-warning')).toBeVisible()
	await expect(page.getByTestId('kit-banner-neutral')).toBeVisible()
	const confirmBar = page.getByTestId('kit-confirm-bar')
	await confirmBar.getByRole('button', { name: '确认应用' }).click()
	await expect(page.getByTestId('kit-confirm-state')).toContainText(
		'已确认应用风格校准',
	)
})

test('kit compare: B1 aspect ratios, M4 sunken pane, 1440 one-screen 4 cards & impact dispositions', async () => {
	const expectedRatios: Record<string, number> = {
		portrait: 3 / 4,
		scene: 16 / 9,
		expression: 1,
	}
	for (const vp of V8_VIEWPORTS) {
		await resizeV8Window(app, page, vp.width, vp.height)
		await page.getByTestId('kit-view-compare').click()
		await expect(page.getByTestId('kit-compare-page')).toBeVisible()
		await expectNoHorizontalOverflow('kit-compare-scroll')

		// B1：各比例（立绘 3:4、场景 16:9、表情 1:1）图框严格跟随素材比例，且图高 ≤ 220px
		const frames = await page
			.getByTestId('kit-candidate-compare')
			.locator('[data-compare-item]')
			.evaluateAll((cards) =>
				cards.flatMap((card) => {
					const aspect = card.getAttribute('data-aspect') ?? 'portrait'
					const id = card.getAttribute('data-compare-item') ?? ''
					const status = card.getAttribute('data-status') ?? ''
					const cardW = card.getBoundingClientRect().width
					return Array.from(
						card.querySelectorAll<HTMLElement>('[data-compare-image]'),
					).map((img) => {
						const r = img.getBoundingClientRect()
						return {
							id,
							aspect,
							status,
							cardW,
							width: r.width,
							height: r.height,
						}
					})
				}),
			)
		expect(frames.length).toBeGreaterThanOrEqual(7)
		for (const f of frames) {
			const expected = expectedRatios[f.aspect] ?? 3 / 4
			expect(f.height, `${vp.label} ${f.id} 图高 ≤ 220`).toBeLessThanOrEqual(
				222,
			)
			expect(
				Math.abs(f.width / f.height - expected),
				`${vp.label} ${f.id} (${f.aspect}) 宽高比`,
			).toBeLessThanOrEqual(0.06)
			if (f.status === 'failed') {
				expect(
					f.width,
					`${vp.label} 失败态单图宽度 ≤ 220*ratio`,
				).toBeLessThanOrEqual(220 * expected + 2)
				expect(f.width, `${vp.label} 失败态单图不铺满整卡`).toBeLessThan(
					f.cardW - 60,
				)
			}
		}

		// 1440×900 下四张卡全部落在面板可视区域内一屏放下
		if (vp.width === 1440) {
			const panelBox = await boxOf('kit-compare-main')
			const cardBottoms = await page
				.getByTestId('kit-candidate-compare')
				.locator('[data-compare-item]')
				.evaluateAll((cards) =>
					cards.map((c) => c.getBoundingClientRect().bottom),
				)
			expect(cardBottoms.length).toBe(4)
			for (const bottom of cardBottoms) {
				expect(bottom).toBeLessThanOrEqual(panelBox.y + panelBox.height + 1)
			}
		}

		// 1920 宽下第一行至少 3 张卡片并排
		if (vp.width === 1920) {
			const tops = await page
				.getByTestId('kit-candidate-compare')
				.locator('[data-compare-item]')
				.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top))
			const firstTop = tops[0] ?? 0
			const row1Count = tops.filter((t) => Math.abs(t - firstTop) <= 2).length
			expect(row1Count).toBeGreaterThanOrEqual(3)
		}
	}

	await resizeV8Window(app, page, 1440, 900)

	// compare minor：失败态错误文案只出现一次，且页面无「当前处置：」调试文字
	const failedCard = page
		.getByTestId('kit-candidate-compare')
		.locator('[data-compare-item="pier-redraw"]')
	await expect(
		failedCard.locator('[data-compare-status="failed"]'),
	).toHaveCount(1)
	await expect(failedCard).not.toContainText('上次生成未完成')
	await expect(page.getByTestId('kit-compare-page')).not.toContainText(
		'当前处置',
	)

	// M4：CompareView 主列 data-tone="sunken"，亮暗主题下均与卡片 --surface-raised 底色可区分
	const compareMain = page.getByTestId('kit-compare-main')
	await expect(compareMain).toHaveAttribute('data-tone', 'sunken')
	for (const theme of ['light', 'dark'] as const) {
		await setTheme(page, theme)
		await expect
			.poll(
				() =>
					page.evaluate(() => {
						const main = document.querySelector<HTMLElement>(
							'[data-testid="kit-compare-main"]',
						)
						const card = document.querySelector<HTMLElement>(
							'[data-compare-item="lin-portrait"]',
						)
						if (!main || !card) return false
						return (
							getComputedStyle(main).backgroundColor !==
							getComputedStyle(card).backgroundColor
						)
					}),
				{ message: `${theme} 下沉主列底色应与卡片底色不同` },
			)
			.toBe(true)
	}
	await setTheme(page, 'light')

	// 点击候选选项：aria-pressed 变 true、主色外框描边出现、右上勾标渲染
	const candBtn = page
		.getByTestId('kit-candidate-compare')
		.locator(
			'[data-compare-item="lin-portrait"] [data-compare-option="cand-1"]',
		)
	await expect(candBtn).toHaveAttribute('aria-pressed', 'false')
	await candBtn.click()
	await expect(candBtn).toHaveAttribute('aria-pressed', 'true')
	const readOutline = (el: Element) => {
		const cs = getComputedStyle(el)
		return {
			style: cs.outlineStyle,
			width: Number.parseFloat(cs.outlineWidth),
			offset: Number.parseFloat(cs.outlineOffset),
			paint: cs.outline,
		}
	}
	const image = candBtn.locator('[data-compare-image]')
	const outline = await image.evaluate(readOutline)
	expect(outline.style).toBe('solid')
	expect(outline.width).toBeGreaterThanOrEqual(2)
	await expect(candBtn.locator('[data-compare-image] svg')).toBeVisible()

	// 焦点离开再返回：按钮焦点环必须在图片选中描边之外，两者同时保留。
	await page.keyboard.press('Tab')
	await expect(candBtn).not.toBeFocused()
	const blurred = await candBtn.evaluate((el) => getComputedStyle(el).outline)
	await page.keyboard.press('Shift+Tab')
	await expect(candBtn).toBeFocused()
	await expect(candBtn).toHaveAttribute('aria-pressed', 'true')
	const focused = await candBtn.evaluate(readOutline)
	expect(focused.paint).not.toBe(blurred)
	expect(focused.style).toBe('solid')
	expect(focused.width).toBeGreaterThanOrEqual(2)
	expect(focused.offset).toBeGreaterThan(outline.offset + outline.width)
	await expect(image).toHaveCSS('outline', outline.paint)
	await expect(image).toHaveCSS('outline-offset', `${outline.offset}px`)

	// ImpactList：逐项处置 SegmentedTabs 更新选中态
	const impact1 = page
		.getByTestId('kit-impact-list')
		.locator('[data-impact-item="imp-1"]')
	await expect(impact1.getByRole('tab', { name: '同步重绘' })).toHaveAttribute(
		'aria-selected',
		'true',
	)
	await impact1.getByRole('tab', { name: '暂缓处理' }).click()
	await expect(impact1.getByRole('tab', { name: '暂缓处理' })).toHaveAttribute(
		'aria-selected',
		'true',
	)
})

test('kit chat: 392px opaque overlay, M1 quote contrast, maximize, 50% composer cap, image paste & cards', async () => {
	// M7：1280 宽带外框无横向溢出
	await resizeV8Window(app, page, 1280, 800)
	await page.getByTestId('kit-view-chat').click()
	await expectNoHorizontalOverflow('kit-chat-scroll')

	await resizeV8Window(app, page, 1440, 900)
	const panel = page.getByTestId('kit-chat-panel')
	await expect(panel).toBeVisible()
	await expect(panel).toHaveAttribute('data-over-stage', 'false')

	// M1：用户气泡引用行计算色相对气泡底色在亮色与暗色下对比度均 ≥ 4.5:1
	for (const theme of ['light', 'dark'] as const) {
		await setTheme(page, theme)
		await expect
			.poll(
				async () => {
					const quoteColors = await page.evaluate(() => {
						const userRow = document.querySelector<HTMLElement>(
							'[data-testid="kit-message-list"] [data-sender="user"]',
						)
						const bubble = userRow?.firstElementChild as HTMLElement | null
						const quote = bubble?.querySelector<HTMLElement>('span')
						return {
							fg: quote ? getComputedStyle(quote).color : '',
							bg: bubble ? getComputedStyle(bubble).backgroundColor : '',
						}
					})
					return wcagContrast(quoteColors.fg, quoteColors.bg)
				},
				{ message: `${theme} 用户气泡引用行对比度` },
			)
			.toBeGreaterThanOrEqual(4.5)
	}
	await setTheme(page, 'light')

	// 等待入场动画落定后测量几何与表面
	await page.waitForTimeout(320)
	const panelBox = await boxOf('kit-chat-panel')
	expect(Math.abs(panelBox.width - 392)).toBeLessThanOrEqual(2)
	const unmaxPaint = await readSurfacePaint('kit-chat-panel')
	expect(unmaxPaint.radius).toBe('20px')
	expect(unmaxPaint.alpha).toBe(1)
	expect(unmaxPaint.backdropFilter).toBe('none')

	// 无全屏遮罩（scrim），且面板开合不挤压底层舞台宽度
	const hasVisibleScrim = await page.evaluate(() =>
		Array.from(document.querySelectorAll('[class*="scrim"]')).some((el) => {
			const r = el.getBoundingClientRect()
			return r.width > 0 && r.height > 0
		}),
	)
	expect(hasVisibleScrim).toBe(false)
	const underlayOpen = (await boxOf('kit-chat-underlay')).width
	await panel.getByRole('button', { name: '关闭' }).click()
	await expect(panel).toBeHidden()
	const underlayClosed = (await boxOf('kit-chat-underlay')).width
	expect(Math.round(underlayOpen)).toBe(Math.round(underlayClosed))

	// 重新打开并最大化：铺满视口、0px 圆角、底色与常态完全一致，再还原
	await page.getByTestId('kit-chat-toggle').click()
	await expect(panel).toBeVisible()
	await page.waitForTimeout(320)
	await panel.getByRole('button', { name: '最大化' }).click()
	await expect(panel).toHaveAttribute('data-maximized', 'true')
	const maxBox = await boxOf('kit-chat-panel')
	expect(Math.round(maxBox.width)).toBe(1440)
	const maxPaint = await readSurfacePaint('kit-chat-panel')
	expect(maxPaint.radius).toBe('0px')
	expect(maxPaint.bg).toBe(unmaxPaint.bg)
	await panel.getByRole('button', { name: '还原' }).click()
	await expect(panel).toHaveAttribute('data-maximized', 'false')

	// Composer 向上展开：严格留在面板内且高度 ≤ 面板高度 50%
	const composer = page.getByTestId('kit-composer')
	await composer.getByRole('button', { name: '展开输入框' }).click()
	await expect(composer).toHaveAttribute('data-expanded', 'true')
	const panelAfter = await boxOf('kit-chat-panel')
	const compExpanded = await boxOf('kit-composer')
	expect(compExpanded.height).toBeLessThanOrEqual(panelAfter.height * 0.5 + 2)
	expect(compExpanded.y + compExpanded.height).toBeLessThanOrEqual(
		panelAfter.y + panelAfter.height + 1,
	)
	await composer.getByRole('button', { name: '收起输入框' }).click()
	await expect(composer).toHaveAttribute('data-expanded', 'false')

	// 粘贴图片进 Composer textarea → AttachmentStrip 立即增加一张缩略图
	const thumbsBefore = await composer.locator('img').count()
	await composer.locator('textarea').evaluate((el) => {
		const png = new Uint8Array([
			137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1,
			0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84,
			120, 156, 99, 248, 207, 192, 0, 0, 3, 1, 1, 0, 24, 221, 141, 176, 0, 0, 0,
			0, 73, 69, 78, 68, 174, 66, 96, 130,
		])
		const dt = new DataTransfer()
		dt.items.add(new File([png], 'paste-ref.png', { type: 'image/png' }))
		const ev = new ClipboardEvent('paste', {
			clipboardData: dt,
			bubbles: true,
			cancelable: true,
		})
		el.dispatchEvent(ev)
	})
	await expect(composer.locator('img')).toHaveCount(thumbsBefore + 1)
	// 点击 AttachmentStrip 缩略图打开会话图片预览 Dialog，图片解码完成且按 Esc 关闭
	await composer.locator('button:has(img)').first().click()
	const previewDialog = page.getByTestId('kit-chat-preview-dialog')
	await expect(previewDialog).toBeVisible()
	const previewImg = previewDialog.locator('img')
	await expect(previewImg).toBeVisible()
	await expect(previewImg).toHaveJSProperty('complete', true)
	expect(
		await previewImg.evaluate((el) => (el as HTMLImageElement).naturalWidth),
	).toBeGreaterThan(0)
	await page.keyboard.press('Escape')
	await expect(previewDialog).toBeHidden()

	// ContextChips 移除一项 + 发送消息追加到 MessageList
	const removeChips = composer.getByRole('button', { name: '移除定位焦点' })
	await expect(removeChips).toHaveCount(2)
	await removeChips.first().click()
	await expect(removeChips).toHaveCount(1)

	await composer.locator('textarea').fill('请把码头夜景的冷雾再压深半档')
	await composer.getByRole('button', { name: '发送' }).click()
	await expect(page.getByTestId('kit-message-list')).toContainText(
		'请把码头夜景的冷雾再压深半档',
	)

	// DecisionCard 批准 + ActionCard（文字差异与前后对比图）绝不含撤销按钮
	await page.getByTestId('kit-decision-approve').click()
	const decision = page.getByTestId('kit-decision-card')
	await expect(decision).toContainText('已同意')
	await expect(decision).toContainText('已执行 · 2 项场景设定已更新')

	const diffCard = page.getByTestId('kit-action-card-diff')
	const imgCard = page.getByTestId('kit-action-card-img')
	await expect(diffCard).toBeVisible()
	await expect(imgCard).toBeVisible()
	await expect(diffCard.locator('button')).toHaveCount(0)
	await expect(imgCard.getByRole('button', { name: /撤销|还原/ })).toHaveCount(
		0,
	)
	const previews = imgCard.getByRole('button')
	await expect(previews).toHaveCount(2)
	for (const i of [0, 1]) {
		const trigger = previews.nth(i)
		const src = await trigger.locator('img').getAttribute('src')
		if (!src) throw new Error('缺少对照图')
		if (i === 0) await trigger.click()
		else await trigger.press('Enter')
		const zoom = page.getByRole('dialog').locator('[data-zoom-img]')
		await expect(zoom).toBeVisible()
		await expect(zoom).toHaveAttribute('src', src)
		await page.keyboard.press('Escape')
		await expect(zoom).toBeHidden()
		await expect(trigger).toBeFocused()
	}
})

test('kit composite matrices (data / chapternav-280 / notifications / usage / compare / chat / chat-max)', async () => {
	await page.getByTestId('kit-view-data').click()
	await page.getByTestId('kit-data-tab-directory').click()
	for (const vp of ['kit-data-left-vp', 'kit-data-main-vp']) {
		await page.getByTestId(vp).evaluate((el) => {
			el.scrollTop = 0
		})
	}
	await shootMatrix(app, page, 'kit-data')

	// 补拍：ChapterNav 放在 280 宽列、非多选态
	await page.getByTestId('kit-data-tab-narrow280').click()
	await expect(page.getByTestId('kit-chapternav-280')).toBeVisible()
	expect(
		Math.abs((await boxOf('kit-data-nav-280')).width - 280),
	).toBeLessThanOrEqual(2)
	await expect(
		page.getByTestId('kit-chapternav-280').locator('input[type="checkbox"]'),
	).toHaveCount(0)
	await shootMatrix(app, page, 'kit-chapternav-280')
	await page.getByTestId('kit-data-tab-directory').click()

	await page.getByTestId('kit-popover-trigger').click()
	await expect(page.getByTestId('kit-popover-notifications')).toBeVisible()
	await shootMatrix(app, page, 'kit-notifications')
	await page.keyboard.press('Escape')
	await expect(page.getByTestId('kit-popover-notifications')).toBeHidden()

	await page.getByTestId('kit-view-usage').click()
	await page.getByTestId('kit-usage-scroll').evaluate((el) => {
		el.scrollTop = 0
	})
	await shootMatrix(app, page, 'kit-usage')

	await page.getByTestId('kit-view-compare').click()
	await page.getByTestId('kit-compare-scroll').evaluate((el) => {
		el.scrollTop = 0
	})
	await shootMatrix(app, page, 'kit-compare')

	await page.getByTestId('kit-view-chat').click()
	const chatPanel = page.getByTestId('kit-chat-panel')
	await expect(chatPanel).toBeVisible()
	await shootMatrix(app, page, 'kit-chat')

	// 补拍：ChatPanel 最大化态（同底色、内容限宽 820）
	await chatPanel.getByRole('button', { name: '最大化' }).click()
	await expect(chatPanel).toHaveAttribute('data-maximized', 'true')
	await page.waitForTimeout(260)
	await shootMatrix(app, page, 'kit-chat-max')
	await chatPanel.getByRole('button', { name: '还原' }).click()
	await expect(chatPanel).toHaveAttribute('data-maximized', 'false')

	await page.getByTestId('kit-view-controls').click()
})
