import { ok } from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { recordW3, verifyW3Shots } from './support/parity-evidence'
import { callCreator, publishV8Chapter } from './support/project'
import { namedButton, renderAudit, visit } from './support/render-audit'
import { setTheme, V8_THEMES, waitFontsAndImages } from './support/shoot'
import { localCrew, onStudio } from './support/studio'

test('W3 S03/S04 · 真实设定集出现位置、固定图格和正常/异常文案', async () => {
	const info = test.info()
	await onStudio(
		info,
		async (page, { workId }, shot) => {
			const audit = renderAudit(page, info)
			await audit.take('zh-CN', 'preflight', page.getByTestId('preflight'))
			const { candidateAssetId: assetId, failedAssetId } =
				await publishV8Chapter(page, workId, { artwork: true })
			const { rows } = await callCreator(page, 'crew.chapters', { workId })
			const { uses } = await callCreator(page, 'bibleAssets.get', {
				workId,
				assetId,
				throughChapterId: rows[0].chapterId,
			})
			const expected = [...new Set(uses.map((u) => u.chapterId))].map((id) => {
				const chapter = rows.find((c) => c.chapterId === id)
				ok(chapter)
				const count = new Set(
					uses.filter((u) => u.chapterId === id).map((u) => u.sceneId),
				).size
				return `${chapter.title} · ${count} 场`
			})
			expect(expected.length).toBeGreaterThan(0)
			await namedButton(page, '设定集').click()
			const bible = page.getByTestId('bible')
			const main = bible.getByTestId('bible-main')
			await expect(main).toContainText('爱丽丝')
			await namedButton(page, '调整浏览范围').click()
			const cutoff = bible
				.getByRole('navigation', { name: '截至章节' })
				.getByRole('button', { name: /旧校舍走廊/ })
			await cutoff.click()
			await expect(cutoff).toHaveAttribute('aria-current', 'true')
			// 角色详情内的出场页签使用相同的真实素材消费记录。
			await main.getByRole('tab', { name: '出场', exact: true }).click()
			const heading = bible.getByRole('heading', {
				name: '出现位置',
				exact: true,
			})
			const section = heading.locator('..')
			await expect(section.locator(':scope > div')).toHaveText(expected)
			await audit.take('zh-CN', 'bible-appearances', heading)
			console.info('W3 角色出现位置', expected)
			await shot('bible-appearances', section, async (width) => {
				await expect(section.locator(':scope > div')).toHaveText(expected)
				await expect(section).toBeInViewport({ ratio: 1 })
				await expect(
					main.getByRole('heading', { name: '出现位置' }),
				).toHaveCount(1)
				await expect(bible.locator('[data-pane-width="300"]')).toBeVisible({
					visible: width >= 1600,
				})
				await expect(bible.getByRole('searchbox')).toHaveCount(0)
				await expect(bible.getByRole('combobox')).toHaveCount(0)
				await expect(main.locator('[data-tile-variant="portrait"]')).toHaveCSS(
					'width',
					'180px',
				)
				await expect(main.locator('[data-tile-variant="portrait"]')).toHaveCSS(
					'height',
					'240px',
				)
				expect(
					await main.evaluate((el) => el.scrollWidth - el.clientWidth),
				).toBe(0)
				if (width === 1440)
					expect(
						await main.evaluate((el) => el.scrollHeight - el.clientHeight),
					).toBe(0)
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth),
				).toBe(width)
			})
			const { items } = await callCreator(page, 'crew.items', {
				workId,
				status: 'open',
			})
			expect(items).toContainEqual(
				expect.objectContaining({
					sourceKind: 'asset_failure',
					target: expect.objectContaining({ id: failedAssetId }),
				}),
			)
			await visit(page, '/assets')
			const error = page.getByTestId('asset-error')
			await expect(error).toContainText('出错图片 · 1')
			await audit.take('zh-CN', 'asset-error', error)
			await audit.finish(
				['preflight', 'bible-appearances', 'asset-error'],
				['zh-CN'],
			)
		},
		undefined,
		{ libraryHost: true },
	)
})

// 实测制作槽旁下沉侧栏上的小字，不拿“理论上的”色板对比代替页面。
async function checkSidebar(page: Page) {
	const text = page
		.getByTestId('shell-current-work')
		.getByRole('heading', { name: '当前作品' })
	await expect(text).toBeInViewport({ ratio: 1 })
	await expect(text).toHaveCSS('font-size', '12px')
	for (const theme of V8_THEMES) {
		await setTheme(page, theme)
		const ratio = await text.evaluate((el) => {
			const sidebar = el.closest('[data-testid="shell-sidebar"]')
			const ctx = document.createElement('canvas').getContext('2d')
			if (!ctx || !sidebar) throw new Error('无法测量下沉侧栏颜色')
			const luminance = (color: string) => {
				ctx.clearRect(0, 0, 1, 1)
				ctx.fillStyle = color
				ctx.fillRect(0, 0, 1, 1)
				const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
				if (a !== 255) throw new Error(`非不透明背景：${color}`)
				const linear = (channel: number) => {
					const n = channel / 255
					return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
				}
				return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
			}
			const bg = luminance(getComputedStyle(sidebar).backgroundColor)
			const fg = luminance(getComputedStyle(el).color)
			return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)
		})
		console.info(`W3 ${theme} 侧栏 12px：${ratio.toFixed(2)}:1`)
		expect(ratio, `${theme} 侧栏小字 AA`).toBeGreaterThanOrEqual(4.5)
	}
	await setTheme(page, 'light')
}

// 真实导入长目录，打开「章节优先」时由 Creator 逐页读取，不延迟或接管 IPC。
async function queueBook(page: Page, folder: string) {
	const title = '沿岸航海日志'
	const sourcePath = join(folder, `${title}.txt`)
	await writeFile(
		sourcePath,
		Array.from(
			{ length: 320 },
			(_, i) => `第${i + 1}章 北岸灯塔\n第${i + 1}天，潮水退到礁石深处。\n`,
		).join('\n'),
	)
	const imported = await callCreator(page, 'import.file', {
		title,
		sourcePath,
		folder,
		encoding: 'utf-8',
	})
	if (imported.status !== 'ready')
		throw new Error(`无法导入长目录：${JSON.stringify(imported)}`)
	const checked = await callCreator(page, 'import.revise', {
		projectDir: imported.projectDir,
		layout: {
			...imported.suggested,
			autoFinalize: true,
			confirmFirstChapter: false,
		},
		selectedIllustrations: [],
	})
	if (checked.status !== 'ready')
		throw new Error(`无法确认长目录：${JSON.stringify(checked)}`)
	const first = await callCreator(page, 'crew.chapters', {
		workId: checked.workId,
	})
	expect(first.nextCursor).toBeTruthy()
	return checked.workId
}

async function panelMotion(page: Page, reduced: boolean) {
	const studio = page.getByTestId('studio')
	const panel = page.getByTestId('shell-session')
	const before = await studio.boundingBox()
	ok(before)
	const probe = await page.evaluateHandle(() => {
		const motions: { name: string; ms: number }[] = []
		const watch = (e: AnimationEvent) => {
			if (
				e.target instanceof HTMLElement &&
				e.target.dataset.testid === 'shell-session'
			) {
				motions.push({
					name: e.animationName,
					ms:
						1000 *
						Number.parseFloat(getComputedStyle(e.target).animationDuration),
				})
			}
		}
		document.addEventListener('animationstart', watch)
		return { motions, watch }
	})
	await page.keyboard.press('Control+j')
	await expect(
		panel.getByTestId('session-compose').getByRole('textbox'),
	).toBeVisible()
	await expect(panel).toBeInViewport({ ratio: 1 })
	expect(await studio.boundingBox()).toEqual(before)
	await page.keyboard.press('Escape')
	await expect(panel).toHaveCount(0)
	expect(await studio.boundingBox()).toEqual(before)
	const motions = await probe.evaluate(({ motions, watch }) => {
		document.removeEventListener('animationstart', watch)
		return motions
	})
	console.info('W3 会话动画', motions)
	if (reduced) expect(motions.filter((m) => m.ms > 0.01)).toEqual([])
	else
		expect.soft(motions, '制作台会话须有 280ms 滑入与 140ms 滑出').toEqual([
			{ name: expect.stringContaining('chat-panel-in'), ms: 280 },
			{ name: expect.stringContaining('chat-panel-out'), ms: 140 },
		])
}

async function reorder(page: Page, initial: string[], reduced: boolean) {
	const waiting = page.getByTestId('waiting-works')
	const rows = waiting.locator('[data-sortable-item]')
	const handles = waiting.getByRole('button', { name: '拖动调整顺序' })
	const assertOrder = async (ids: string[]) => {
		await expect
			.poll(async () =>
				(await callCreator(page, 'crew.queue', {})).entries.map(
					(row) => row.workId,
				),
			)
			.toEqual(ids)
		await expect
			.poll(() =>
				rows.evaluateAll((nodes) =>
					nodes.map((node) => node.getAttribute('data-sortable-item')),
				),
			)
			.toEqual(ids)
	}
	await assertOrder(initial)
	const start = await handles.nth(1).boundingBox()
	const target = await handles.first().boundingBox()
	ok(start && target)
	const x = start.x + start.width / 2
	await page.mouse.move(x, start.y + start.height / 2)
	await page.mouse.down()
	try {
		await page.mouse.move(x, target.y, { steps: 12 })
		await expect(rows.nth(1)).toHaveAttribute('data-dragging', 'true')
		await expect(
			rows.first().locator('[data-drop-position="before"]'),
		).toBeVisible()
		await expect(rows.first()).toHaveCSS(
			'transition-duration',
			reduced ? '0s' : '0.22s',
		)
		await expect
			.poll(() =>
				rows
					.first()
					.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42),
			)
			.toBeCloseTo(start.y - target.y, 0)
	} finally {
		await page.mouse.up()
	}
	await assertOrder([...initial].reverse())
	// 不以 focus() 冒充键盘焦点；Tab 离开再 Shift+Tab 返回，验实际焦点环。
	await handles.first().press('Tab')
	await page.keyboard.press('Shift+Tab')
	await expect(handles.first()).toBeFocused()
	expect(
		await handles.first().evaluate((el) => {
			const s = getComputedStyle(el)
			return (
				el.matches(':focus-visible') &&
				s.outlineStyle === 'solid' &&
				parseFloat(s.outlineWidth) >= 2 &&
				s.outlineColor !== 'rgba(0, 0, 0, 0)'
			)
		}),
	).toBe(true)
	await page.keyboard.press('Alt+ArrowDown')
	await assertOrder(initial)
}

async function chapters(page: Page, reduced: boolean) {
	const card = page
		.getByTestId('queue-work')
		.filter({ hasText: '沿岸航海日志' })
	const expand = namedButton(card, '章节优先')
	const list = card.getByTestId('queue-chapters')
	// 本地读取可能只占一个绘制周期；在点击前监听实际挂载的骨架，避免轮询漏掉它。
	const skeleton = await card.evaluateHandle((el) => {
		const seen: { ms: number; iterations: string }[] = []
		const observer = new MutationObserver(() => {
			const span = el.querySelector(
				'[data-testid="queue-chapters"] > span:only-child',
			)
			if (!span?.getClientRects().length) return
			const style = getComputedStyle(span)
			if (style.animationName.includes('skeleton-wave'))
				seen.push({
					ms: Number.parseFloat(style.animationDuration) * 1000,
					iterations: style.animationIterationCount,
				})
		})
		observer.observe(el, { subtree: true, childList: true })
		return { seen, observer }
	})
	await expand.click()
	await expect(list).toContainText('北岸灯塔')
	const states = await skeleton.evaluate(({ seen, observer }) => {
		observer.disconnect()
		return seen
	})
	expect(states.length).toBeGreaterThan(0)
	console.info('W3 分页目录骨架', states[0])
	expect(states[0].ms).toBeCloseTo(reduced ? 0.01 : 1400, 3)
	expect(states[0].iterations).toBe(reduced ? '1' : 'infinite')
	await expect(list.locator(':scope > span:only-child')).toHaveCount(0)
	const scroll = page.getByTestId('queue-content-scroll')
	const titlebar = page.getByRole('banner')
	if (!process.env.NL_CHROMIUM && !process.env.NL_STUDIO_WEB)
		await expect(titlebar).toBeVisible()
	const fixed = () =>
		Promise.all([
			titlebar.evaluateAll((items) =>
				items.map((el) => el.getBoundingClientRect().toJSON()),
			),
			page.evaluate(() => window.scrollY),
			page.getByTestId('shell-sidebar').boundingBox(),
			page
				.getByRole('heading', { name: '制作队列', exact: true })
				.boundingBox(),
		])
	const before = await fixed()
	const top = () => scroll.evaluate((el) => el.scrollTop)
	const old = await top()
	await scroll.hover({ position: { x: 12, y: 12 } })
	await page.mouse.wheel(0, 420)
	await expect.poll(top).toBeGreaterThan(old)
	expect(await fixed()).toEqual(before)
	await expand.click()
	await expect(list).toHaveCount(0)
}

for (const mode of ['normal', 'reduced'] as const) {
	test(`W3 S04/S05 · 真实队列、会话、进度及录制 ${mode}`, async () => {
		const info = test.info()
		const reduced = mode === 'reduced'
		await onStudio(
			info,
			async (page, { workId }, _shot, resize) => {
				page.setDefaultTimeout(12_000)
				const logId = await queueBook(page, info.outputDir)
				const server = await localCrew(page)
				try {
					await page.emulateMedia({
						reducedMotion: reduced ? 'reduce' : 'no-preference',
					})
					expect(
						await page.evaluate(
							() => matchMedia('(prefers-reduced-motion: reduce)').matches,
						),
					).toBe(reduced)
					await resize(1440, 900)
					await checkSidebar(page)
					await waitFontsAndImages(page)
					const waiting = page
						.getByTestId('waiting-works')
						.getByTestId('queue-work')
					const card = page
						.getByTestId('queue-work')
						.filter({ hasText: '雾港夜色' })
					const progress = async (percent: number) => {
						const bar = card.getByRole('progressbar', { name: '已发布' })
						await expect(bar).toHaveAttribute('aria-valuenow', String(percent))
						await expect(bar.locator(':scope > div')).toHaveCSS(
							'transition-duration',
							reduced ? '0s' : '0.26s',
						)
						await expect
							.poll(() =>
								bar.evaluate((el) => {
									const fill = el.firstElementChild
									if (!fill) throw new Error('进度填充缺失')
									return (
										100 *
										(1 +
											new DOMMatrix(getComputedStyle(fill).transform).m41 /
												el.getBoundingClientRect().width)
									)
								}),
							)
							.toBeCloseTo(percent, 0)
						console.info(`W3 实际发布进度 ${percent}%`)
					}
					await recordW3(page, info, mode, async () => {
						await panelMotion(page, reduced)
						await namedButton(page, '打开制作队列').click()
						await expect(
							page.getByTestId('production-queue-page'),
						).toContainText('没有排队的作品')
						const order = [logId, workId]
						for (const [index, id] of order.entries()) {
							await callCreator(page, 'crew.start', {
								workId: id,
								autoStart: false,
							})
							await expect(waiting).toHaveCount(index + 1)
						}
						await expect(card).toContainText('排队中')
						await progress(0)
						await reorder(page, order, reduced)
						await chapters(page, reduced)
						for (const count of [1, 0]) {
							await namedButton(waiting.first(), '立即停止').click()
							await expect(waiting).toHaveCount(count)
						}
						await expect(card).toContainText('已停止')
						expect(server.requests).toHaveLength(0)
						// 让离线 W4 真正走到首章试读闸门；确认后发布第二章，检查两次进度而非等一个满格。
						await publishV8Chapter(page, workId, {
							artwork: true,
							onPlaytest: async () => {
								await progress(50)
								await expect(card).toContainText('待确认')
								await page.getByTestId('open-studio').click()
								await namedButton(page, '试玩').click()
								await expect(page.locator('.nl-player')).toHaveAttribute(
									'data-chapter-id',
									'ch0001',
								)
								await namedButton(page, '确认本章').click()
								await expect(namedButton(page, '确认本章')).toBeHidden()
								await namedButton(page, '菜单').click()
								await namedButton(page, '返回书库').click()
								await namedButton(page, '打开制作队列').click()
							},
						})
						await progress(100)
						await expect(card).toContainText('需要处理')
						await expect(namedButton(card, '去处理')).toBeEnabled()
						if (reduced) {
							expect(
								await page.evaluate(() =>
									document
										.getAnimations()
										.filter(
											(a) =>
												a.playState === 'running' &&
												Number(a.effect?.getComputedTiming().duration) > 1,
										)
										.map((a) => a.id),
								),
							).toEqual([])
							await expect(page.getByTestId('queue-content-scroll')).toHaveCSS(
								'scroll-behavior',
								'auto',
							)
						}
					})
				} finally {
					await server.close()
				}
			},
			undefined,
			{ libraryHost: true },
		)
	})
}

test('W3 S02 · 逐个验证 88 组 × 三档 × 亮暗实拍 PNG', async () => {
	const dir = process.env.NL_SHOTS_DIR
	if (!dir)
		return test.skip(true, 'S02 专项检查需要 NL_SHOTS_DIR 中已有 47 全套截图')
	await verifyW3Shots(dir)
})
