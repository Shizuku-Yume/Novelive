import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import sharp from 'sharp'
import {
	candidateColors,
	installProjection,
	workId,
} from '../fixtures/creation-ui/projection'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

/** 键盘可达性：Tab 聚焦行内操作要露出，候选卡 radio 要有可见焦点环 */
test('M5 keyboard focus reveals row actions and candidate radios show a focus ring', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-a11y-'))
	try {
		const cache = join(profile, 'cache', 'creation-ui')
		await mkdir(cache, { recursive: true })
		await Promise.all(
			['visual', 'portrait', 'reference'].flatMap((prefix) =>
				candidateColors.map((background, index) =>
					sharp({
						create: {
							width: prefix === 'portrait' ? 80 : 160,
							height: prefix === 'portrait' ? 120 : 90,
							channels: 3,
							background,
						},
					})
						.png()
						.toFile(join(cache, `${prefix}-${index + 1}.png`)),
				),
			),
		)
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await expect(page.getByText('创作端已就绪')).toBeAttached()
			const fixture = await installProjection(app)

			// ---- 确认点 1：候选卡 radio 的焦点环 ----
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/confirm/visual`
			}, workId)
			const main = page.getByRole('group', { name: '主视觉', exact: true })
			await expect(main.getByRole('radio')).toHaveCount(3)
			// radio 视觉隐藏（opacity 0 铺满 label），键盘聚焦时焦点环必须画在卡片图片上
			await main.getByRole('radio').first().focus()
			const ring = await main
				.getByRole('radio')
				.first()
				.evaluate((input) => {
					const image = input.parentElement?.querySelector('img')
					if (!image)
						return { found: false, outlineStyle: '', outlineWidth: '0px' }
					const style = getComputedStyle(image)
					return {
						found: true,
						outlineStyle: style.outlineStyle,
						outlineWidth: style.outlineWidth,
					}
				})
			// Chromium 把 outline 宽度对齐到物理像素，非整数倍 DPR 下会出现 1.6px
			// 这类回读值；断言其非零且贴齐 token（2px），不按字面等值比较
			expect(ring.found).toBe(true)
			expect(ring.outlineStyle).toBe('solid')
			expect(Number.parseFloat(ring.outlineWidth)).toBeGreaterThanOrEqual(1.5)
			expect(Number.parseFloat(ring.outlineWidth)).toBeLessThanOrEqual(2.5)
			// 箭头键在同名 radio 组内移动并选中（原生 radiogroup 行为）
			await page.keyboard.press('ArrowDown')
			expect(
				await main
					.getByRole('radio')
					.evaluateAll((inputs) =>
						inputs.indexOf(document.activeElement as HTMLInputElement),
					),
			).toBeGreaterThanOrEqual(0)
			expect(await main.getByRole('radio').nth(1).isChecked()).toBe(true)
			// ---- 制作页：行内操作键盘聚焦时露出 ----
			await fixture.publish('finished')
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/production`
			}, workId)
			const row = page.getByRole('listitem', { name: '潮汐' })
			await expect(row).toBeVisible()
			// 运行记录现在是深链（ButtonLink → <a>），行内操作按 DOM 序：
			// 游玩 → 编辑 → 运行记录 → ⋯（已发布章节的全套操作）。
			const runsButton = row.getByRole('link', { name: '运行记录' })
			// 透明度在 .row-actions 容器上（子元素继承组透明，自身 computed 恒为 1）
			const containerOpacity = async () =>
				runsButton.evaluate(
					(el) =>
						+getComputedStyle(el.closest('.row-actions') as HTMLElement)
							.opacity,
				)
			// 鼠标未悬停、未聚焦时行内操作组透明
			expect(await containerOpacity()).toBe(0)
			// 键盘聚焦到行内按钮：:focus-within 让整组 row-actions 露出
			await runsButton.focus()
			await expect
				.poll(async () => (await containerOpacity()).toString())
				.toBe('1')
			// 焦点环可见（base.css 全局 button:focus-visible）
			const outline = await runsButton.evaluate((el) => {
				const style = getComputedStyle(el)
				return { style: style.outlineStyle, width: style.outlineWidth }
			})
			expect(outline.style).toBe('solid')
			expect(Number.parseFloat(outline.width)).toBeGreaterThanOrEqual(1.5)
			expect(Number.parseFloat(outline.width)).toBeLessThanOrEqual(2.5)
			// Tab 顺序在行内继续下去：运行记录 → ⋯ 更多菜单
			// （运行追踪已并入运行记录页，行内不再有第二个记录入口；
			// DOM 顺序即焦点顺序，下一棒是行尾的更多菜单触发器）。
			await page.keyboard.press('Tab')
			const focusedLabel = await page.evaluate(
				() => document.activeElement?.getAttribute('aria-label') ?? '',
			)
			expect(focusedLabel).toContain('更多')
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
