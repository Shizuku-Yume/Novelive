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

/** 键盘可达性：Tab 聚焦行内操作要露出，工作台左栏卡与候选缩略图键盘可用且有可见焦点环 */
test('M5 keyboard focus reveals row actions; workbench rail items activate and candidates show a focus ring', async () => {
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

			// ---- 视觉设定工作台：左栏卡与候选缩略图的键盘可达性 ----
			// （确认点 1 的三选一 radio 已废——工作台左栏每项是一张卡，
			// Enter/Space 激活后 aria-current 跟随、选中的卡进 URL ?card=）
			await page.evaluate((id) => {
				location.hash = `#/work/${id}/visual`
			}, workId)
			await expect(page.getByTestId('visual-page')).toBeVisible()
			const styleItem = page.getByTestId('visual-rail-item-style')
			const keeperItem = page.getByTestId('visual-rail-item-keeper')
			await expect(styleItem).toBeVisible()
			await expect(keeperItem).toBeVisible()
			// Enter 激活画风卡：初始选中就是画风——aria-current 落在它身上；
			// 画风是默认卡，URL 的 card 参数按规范化省略（默认卡不占参数）。
			await styleItem.focus()
			await page.keyboard.press('Enter')
			await expect(styleItem).toHaveAttribute('aria-current', 'true')
			await expect(page).not.toHaveURL(/card=/)
			// Space 激活角色卡：aria-current 换到 keeper，画风卡不再是当前项；
			// URL 同步选中态 ?card=keeper（useSelectedCard 把选中态写进
			// search params）——候选缩略图在角色卡里，后续焦点环断言需要
			// keeper 停留选中。
			await keeperItem.focus()
			await page.keyboard.press('Space')
			await expect(keeperItem).toHaveAttribute('aria-current', 'true')
			await expect(page).toHaveURL(/card=keeper/)
			await expect(styleItem).not.toHaveAttribute('aria-current', 'true')
			// 候选缩略图（守塔人 · 旧外套 版本 1 的三张 batch 候选）键盘聚焦时
			// 必须有可见焦点环。候选是视觉隐藏 radio + label 的结构（选一个
			// 装为生效基准）：键盘焦点落在 input 上，焦点环画在候选图上
			//（candidateLabel input:focus-visible ~ img 规则）。
			const candidate = page.getByTestId('candidate-coat-1-1')
			await expect(candidate).toBeVisible()
			const radio = candidate.getByRole('radio')
			// :focus-visible 只吃键盘模态：上面的 Enter/Space 已经建立键盘
			// 模态，随后的程序化 focus 继承该模态（Chromium 焦点可见性启发
			// 式），与创作者真实按 Tab 走到缩略图是同一个焦点环分支。
			await radio.focus()
			await expect(radio).toBeFocused()
			const ring = await candidate.locator('img').evaluate((element) => {
				const style = getComputedStyle(element)
				return {
					found: true,
					outlineStyle: style.outlineStyle,
					outlineWidth: style.outlineWidth,
				}
			})
			// Chromium 把 outline 宽度对齐到物理像素，非整数倍 DPR 下会出现 1.6px
			// 这类回读值；断言其非零且贴齐 token（2px），不按字面等值比较
			expect(ring.outlineStyle).toBe('solid')
			expect(Number.parseFloat(ring.outlineWidth)).toBeGreaterThanOrEqual(1.5)
			expect(Number.parseFloat(ring.outlineWidth)).toBeLessThanOrEqual(2.5)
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
