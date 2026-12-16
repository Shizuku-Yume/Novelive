import { join } from 'node:path'
import { expect, type Locator, test } from '@playwright/test'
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
			await open('书库')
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
