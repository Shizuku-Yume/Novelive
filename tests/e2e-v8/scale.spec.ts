import { join } from 'node:path'
import { expect, type Locator, test } from '@playwright/test'
import sharp from 'sharp'
import { withLibrary } from './support/library-window'
import { resizeV8Window, setTheme, waitFontsAndImages } from './support/shoot'

async function metrics(item: Locator) {
	await expect(item).toBeInViewport()
	return item.evaluate((node) => {
		const { x, y, width, height } = node.getBoundingClientRect()
		const { fontSize: font, color, fontWeight: weight } = getComputedStyle(node)
		return { x, y, width, height, font, color, weight }
	})
}

async function expectCentered(heading: Locator) {
	const position = await heading.evaluate((el) => {
		const body = el.parentElement?.getBoundingClientRect()
		const area = el.closest('[data-scroll-viewport]')?.getBoundingClientRect()
		if (!body || !area) throw new Error('空态未放入可用内容区')
		return {
			x: (body.x + body.width / 2 - area.x) / area.width,
			y: (body.y + body.height / 2 - area.y) / area.height,
		}
	})
	expect(position.x).toBeCloseTo(0.5, 2)
	expect(position.y).toBeCloseTo(0.45, 2)
}

test('同一窗口切页，空态、设置标题和表单行不跳位', async () => {
	await withLibrary(async ({ app, page }) => {
		await page.emulateMedia({ reducedMotion: 'reduce' })
		const form = page.getByTestId('settings-content')
		const open = async (name: string) => {
			await page.getByRole('link', { name, exact: true }).click()
		}
		const text = (name: string) => form.getByText(name, { exact: true })
		for (const [width, height] of [
			[1280, 800],
			[2040, 1140],
		]) {
			if (app) await resizeV8Window(app, page, width, height)
			else await page.setViewportSize({ width, height })
			const capture = async (name: string) => {
				await waitFontsAndImages(page)
				const dir = process.env.NL_SHOTS_DIR
				if (dir)
					await page.screenshot({
						path: join(dir, `scale-${name}-${width}-light.png`),
						animations: 'disabled',
					})
			}
			const bodySize = width === 1280 ? '13px' : '14px'
			await open('书库')
			await expect(page.locator('body')).toHaveCSS('font-size', bodySize)
			const library = page.getByRole('heading', {
				name: '接上模型，制作组就能开工',
			})
			await expect(library).toBeVisible()
			await capture('library')
			await expectCentered(library)
			await open('画风库')
			const styles = page.getByRole('heading', { name: '建立自己的画风库' })
			await expect(styles).toBeVisible()
			await capture('styles')
			await expectCentered(styles)
			await page.getByRole('button', { name: '打开制作队列' }).click()
			const idle = page.getByRole('heading', { name: '制作组空闲' })
			await expect(idle).toBeVisible()
			await capture('queue')
			await expectCentered(idle)
			await open('设置')
			await page.getByTestId('nav-general').click()
			await expect(text('界面语言')).toBeVisible()
			await capture('general')
			const heading = (name: string) =>
				form.getByRole('heading', { name, exact: true })
			const general = await metrics(heading('通用'))
			const nav = await metrics(page.getByRole('region', { name: '设置导航' }))
			expect(general.x - nav.x - nav.width).toBeCloseTo(25, 0)
			const language = await metrics(text('界面语言'))
			expect(language.font).toBe(bodySize)
			expect(language.color).toBe(general.color)
			expect(language.weight).toBe('500')
			const pitch = (await metrics(text('主题'))).y - language.y
			for (const [section, label] of [
				['workflow', '制作流程'],
				['writer', '编剧预设'],
				['creation', '创作默认'],
				['advanced', '制作高级'],
			]) {
				await page.getByTestId(`nav-${section}`).click()
				await expect(heading(label)).toBeVisible()
				await capture(section)
				const title = await metrics(heading(label))
				expect(title.x).toBeCloseTo(general.x, 0)
				expect(title.y).toBeCloseTo(general.y, 0)
				expect(title.font).toBe(general.font)
				if (section === 'workflow') {
					for (const name of ['全局默认', '大纲与资料']) {
						await expect(text(name)).toHaveCSS('color', language.color)
						await expect(text(name)).toHaveCSS('font-weight', language.weight)
						await expect(text(name)).toHaveCSS('font-size', language.font)
					}
					const first = await metrics(text('大纲与资料'))
					const second = await metrics(text('首章视觉'))
					expect(first.font).toBe(language.font)
					expect(Math.abs(second.y - first.y - pitch)).toBeLessThan(2)
				}
				if (section === 'creation' || section === 'workflow') {
					await setTheme(page, 'dark')
					const row = text(section === 'creation' ? '改编方向' : '大纲与资料')
					await expect(row).toHaveCSS(
						'color',
						(await metrics(heading(label))).color,
					)
					await setTheme(page, 'light')
				}
				if (section === 'creation') {
					for (const label of [
						'改编方向',
						'目标语言',
						'改编要求',
						'流程预设',
						'忠实度检查',
						'文风审稿',
					]) {
						await expect(text(label)).toHaveCSS('color', language.color)
						await expect(text(label)).toHaveCSS('font-weight', language.weight)
						await expect(text(label)).toHaveCSS('font-size', language.font)
					}
				}
			}
			await page.getByTestId('nav-models').click()
			await expect(text('接入第一个供应商')).toBeInViewport()
			await capture('providers')
			await expectCentered(heading('接入第一个供应商'))
		}
	})
})

test('F6：两档四语的控件与小字，列表和图格贴边时保留选中、键盘焦点两层描边', async () => {
	await withLibrary(async ({ app, page }) => {
		await page.emulateMedia({ reducedMotion: 'reduce' })
		await page.evaluate(() => {
			window.location.hash = '/__dev/kit'
		})
		const byId = (id: string) => page.getByTestId(`kit-${id}`)
		const checkFocus = async (target: Locator, inset: number) => {
			await target.focus()
			await page.keyboard.press('Shift+Tab')
			await page.keyboard.press('Tab')
			await expect(target).toBeFocused()
			await expect(target).toHaveCSS('outline-style', 'solid')
			await expect(target).toHaveCSS('outline-width', '2px')
			await expect(target).toHaveCSS('outline-offset', `-${inset}px`)
		}
		for (const [width, height] of [
			[1280, 800],
			[1920, 1080],
		]) {
			if (app) await resizeV8Window(app, page, width, height)
			else await page.setViewportSize({ width, height })
			await byId('view-controls').click()
			for (const lang of ['zh-CN', 'zh-TW', 'en', 'ja']) {
				await byId(`lang-${lang}`).click()
				await expect(page.locator('html')).toHaveAttribute('lang', lang)
				await expect(byId('btn-primary')).toHaveCSS(
					'height',
					width === 1280 ? '34px' : '36px',
				)
				const sizes = await byId('gallery').evaluate((gallery) =>
					Array.from(gallery.querySelectorAll('*'))
						.filter(
							(el) =>
								el.firstChild?.nodeType === Node.TEXT_NODE && el.clientHeight,
						)
						.map((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
				)
				expect(Math.min(...sizes)).toBe(12)
			}
			await checkFocus(byId('row-1'), 2)
			await byId('view-standard').click()
			const frame = byId('tile-selectable').locator('[data-tile-frame]')
			const button = frame.getByRole('button')
			await button.click()
			await expect(frame).toHaveAttribute('data-selected', 'true')
			for (const theme of ['light', 'dark']) {
				await byId(`theme-${theme}`).click()
				await checkFocus(button, 6)
				await expect(frame).toHaveCSS('overflow', 'hidden')
				await expect(frame).toHaveCSS('width', '120px')
				await expect(frame).toHaveCSS('height', '120px')
				// 直接检查四边中点的实绘像素；只看 CSS 声明会漏掉上层裁切。
				const dir = process.env.NL_SHOTS_DIR
				const image = await frame.screenshot({
					path: dir && join(dir, `scale-tile-${width}-${theme}.png`),
					scale: 'css',
				})
				const { data, info } = await sharp(image)
					.removeAlpha()
					.raw()
					.toBuffer({ resolveWithObject: true })
				const pixel = (x: number, y: number) => {
					const offset = (y * info.width + x) * info.channels
					return data.subarray(offset, offset + 3).toString('hex')
				}
				const edges = (d: number) => [
					pixel(d, 60),
					pixel(info.width - 1 - d, 60),
					pixel(60, d),
					pixel(60, info.height - 1 - d),
				]
				const primary = await frame.evaluate((node) =>
					getComputedStyle(node)
						.getPropertyValue('--color-primary')
						.trim()
						.slice(1),
				)
				expect(edges(1)).toEqual(Array(4).fill(primary))
				expect(edges(3)).not.toContain(primary)
				expect(edges(5)).toEqual(Array(4).fill(primary))
			}
		}
	})
})
