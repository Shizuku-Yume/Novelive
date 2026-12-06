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

/** 键盘可达性：Tab 聚焦行内操作要露出，工作台候选卡缩略图要有可见焦点环 */
test('M5 keyboard focus reveals row actions and workbench candidate thumbs show a focus ring', async () => {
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

			// ---- 视觉设定工作台（task 06/08）：候选卡缩略图的焦点环 ----
			// 三选一 radio 已被候选缩略图按钮取代；焦点环画在卡片图片上
			//（thumbLabel focus-visible 规则），候选间移动走原生 Tab 顺序。
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/confirm/visual`
			}, workId)
			const costume = page.getByRole('group', { name: /守塔人 · 旧外套/ })
			// 缩略图按钮的可及名严格等于「方案 N」（aria-label）；放大预览的
			// 悬浮按钮名字带「放大预览」前缀，锚定正则排除。
			const thumbs = costume.getByRole('button', { name: /^方案 \d$/ })
			await expect(thumbs).toHaveCount(3)
			// :focus-visible 只吃键盘模态：先按一次 Tab 建立键盘模态，
			// 随后的程序化 focus 继承该模态（Chromium 焦点可见性启发式），
			// 与创作者真实按 Tab 走到缩略图是同一个焦点环分支。
			await page.keyboard.press('Tab')
			await thumbs.first().focus()
			const ring = await thumbs.first().evaluate((button) => {
				const image = button.querySelector('img')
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
			// Tab 顺序在候选卡的操作间前进：缩略图之后是它在 DOM 里的下一个
			// 可聚焦操作——放大预览悬浮按钮（聚焦经 :focus-within 露出）；
			// 再往后才是「在这张基础上改」。整组操作键盘都到得了。
			await page.keyboard.press('Tab')
			const zoomLabel = await page.evaluate(
				() => document.activeElement?.getAttribute('aria-label') ?? '',
			)
			expect(zoomLabel).toContain('放大预览')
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
