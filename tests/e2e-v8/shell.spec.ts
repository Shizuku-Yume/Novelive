import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import { launchV8Electron, resizeV8Window, shootMatrix } from './support/shoot'

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
	test(`真实入口：两步欢迎、书库和通知（${reducedMotion}）`, async () => {
		const root = await mkdtemp(join(tmpdir(), 'v8-shell-'))
		const profile = join(root, 'profile')
		const english = reducedMotion === 'reduce'
		try {
			const { app, page } = await launchV8Electron(
				profile,
				join(root, 'home'),
				{ firstRun: true },
			)
			try {
				await page.emulateMedia({ reducedMotion })
				await expect(
					page.getByRole('heading', { name: '欢迎使用 Novelive' }),
				).toBeVisible()
				await page.getByRole('button', { name: /English/ }).click()
				await expect(
					page.getByRole('heading', { name: 'Welcome to Novelive' }),
				).toBeVisible()
				await expect(page.locator('html')).toHaveAttribute('lang', 'en')
				await expect(
					page.getByRole('button', { name: /English/ }),
				).toHaveAttribute('aria-pressed', 'true')
				if (!english)
					await page.getByRole('button', { name: /简体中文/ }).click()
				if (reducedMotion === 'no-preference') {
					await expect(
						page.getByRole('button', { name: '跳过引导' }),
					).toBeEnabled()
					await shootMatrix(app, page, 'welcome-language')
				}
				await page
					.getByRole('button', { name: english ? /^Continue$/ : /^继续$/ })
					.click()
				await expect(
					page.getByRole('heading', {
						name: english ? 'Create or just play' : '创作还是只游玩',
					}),
				).toBeVisible()
				await expect(page.getByText('模型配置', { exact: true })).toHaveCount(0)
				const play = page.getByRole('button', {
					name: english ? 'Just play' : '只游玩',
				})
				const create = page.getByRole('button', {
					name: english ? 'Create' : '创作',
					exact: true,
				})
				await expect(create).toBeEnabled()
				await expect(play).toBeEnabled()
				if (reducedMotion === 'no-preference')
					await shootMatrix(app, page, 'welcome-path')
				await play.click()
				await expect(
					page.getByRole('heading', {
						name: english
							? 'Connect a model to get the crew started'
							: '接上模型，制作组就能开工',
					}),
				).toBeVisible()
				await expect(
					page.locator('[data-role]').filter({ visible: true }),
				).toHaveCount(7)
				await readFile(join(profile, 'onboarding-done'))
				if (english)
					await expect
						.poll(() => readFile(join(profile, 'locale'), 'utf8'))
						.toBe('en')
				expect((await callCreator(page, 'library.list', {})).works).toEqual([])
				await expect(
					page
						.getByRole('navigation', {
							name: english ? 'Main navigation' : '主导航',
						})
						.getByRole('link'),
				).toHaveText(
					english
						? ['Library', 'Style library', 'Usage', 'Settings']
						: ['书库', '画风库', '用量', '设置'],
				)
				await expect(page.getByTestId('shell-production-slot')).toContainText(
					english ? 'Idle' : '空闲',
				)
				if (reducedMotion === 'no-preference')
					await shootMatrix(app, page, 'shell-empty-play')
				const sidebar = page.getByTestId('shell-sidebar')
				const bell = page.getByRole('button', {
					name: english ? 'Notifications' : '通知',
					exact: true,
				})
				const notice = page.getByTestId('shell-notifications')
				const title = page.getByRole('heading', { level: 1 })
				await expect(sidebar).toHaveCSS('border-radius', '20px')
				await expect(sidebar.getByText('NOVELIVE')).toBeVisible()
				await expect(sidebar.getByRole('tablist')).toBeVisible()
				const themeTabs = sidebar.getByRole('tablist')
				await themeTabs
					.getByRole('tab', { name: english ? 'Dark' : '暗色' })
					.click()
				await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
				await themeTabs
					.getByRole('tab', { name: english ? 'System' : '跟随系统' })
					.click()
				await expect(
					themeTabs.getByRole('tab', { name: english ? 'System' : '跟随系统' }),
				).toHaveAttribute('aria-selected', 'true')
				await bell.click()
				await expect(notice).toBeVisible()
				await expect(
					notice.getByText(english ? 'No notifications' : '暂无通知'),
				).toBeVisible()
				await expect
					.poll(async () => {
						const [sideBox, bellBox, noticeBox, titleBox] = await Promise.all([
							sidebar.boundingBox(),
							bell.boundingBox(),
							notice.boundingBox(),
							title.boundingBox(),
						])
						if (!sideBox || !bellBox || !noticeBox || !titleBox) return false
						return (
							noticeBox.x >= sideBox.x + sideBox.width &&
							Math.abs(noticeBox.y - bellBox.y) <= 1 &&
							(titleBox.x >= noticeBox.x + noticeBox.width ||
								titleBox.y >= noticeBox.y + noticeBox.height)
						)
					})
					.toBe(true)
				if (reducedMotion === 'no-preference')
					await shootMatrix(app, page, 'notifications-empty')
				await page.keyboard.press('Escape')
				await expect(page.getByTestId('shell-notifications')).toHaveCount(0)
				// 单边达到阈值不放大；跨过两条边后，导航和主题分段一起换档。
				const current = sidebar.locator('a[aria-current="page"]')
				for (const [width, height, wide] of [
					[1679, 960, false],
					[1680, 959, false],
					[1680, 960, true],
					[1440, 900, false],
				] as const) {
					await resizeV8Window(app, page, width, height)
					await expect(sidebar).toHaveCSS('width', '248px')
					await expect(current).toHaveCSS('height', wide ? '42px' : '40px')
					await expect(current).toHaveCSS('font-size', wide ? '14px' : '13px')
					await expect(bell).toHaveCSS('height', wide ? '34px' : '32px')
					await expect(themeTabs).toHaveCSS('height', wide ? '36px' : '34px')
				}
				const content = page.getByTestId('shell-content-scroll')
				expect(
					await content.evaluate((el) => el.scrollHeight <= el.clientHeight),
				).toBe(true)
				await expect(content).toHaveCSS('overscroll-behavior', 'contain')
				await page.evaluate(() => {
					window.location.hash = '/setup-model'
				})
				await expect(page).toHaveURL(/#\/$/)
			} finally {
				await app.close()
			}
		} finally {
			await rm(root, { recursive: true, force: true })
		}
	})
}

test('真实工程：创建系列及多卷，打开会话宿主，Esc 按层返回', async () => {
	const root = await mkdtemp(join(tmpdir(), 'v8-shell-project-'))
	try {
		const { app, page } = await launchV8Electron(
			join(root, 'profile'),
			join(root, 'home'),
			{ replay: 'off' },
		)
		try {
			const fixture = await createV8Project(page, root)
			await expect
				.poll(async () => {
					const list = await callCreator(page, 'library.list', {})
					return list.works
						.filter((work) => work.project?.seriesId === fixture.seriesId)
						.map((work) => work.workId)
				})
				.toEqual(expect.arrayContaining([fixture.workId, fixture.secondWorkId]))
			const library = page.getByRole('heading', { name: '书库', exact: true })
			const first = page.getByRole('button', { name: '雾港夜色', exact: true })
			const second = page.getByRole('button', {
				name: '第二卷 海港灯影',
				exact: true,
			})
			const current = page.getByTestId('shell-current-work')
			const session = page.getByTestId('shell-session')
			await expect(first).toBeVisible()
			await expect(second).toBeVisible()

			// 即使是真实有效的作品 ID，未登记的占位路由也必须退回书库。
			await page.evaluate((id) => {
				window.location.hash = `/work/${encodeURIComponent(id)}`
			}, fixture.workId)
			await expect(page).toHaveURL(/#\/$/)
			const libraryURL = page.url()
			const expectLibrary = async () => {
				await expect(page).toHaveURL(libraryURL)
				await expect(library).toBeVisible()
				await expect(first).toBeVisible()
				await expect(second).toBeVisible()
				await expect(
					page
						.getByRole('main')
						.getByRole('heading', { name: '雾港夜色', exact: true }),
				).toHaveCount(0)
			}
			await expectLibrary()
			await expect(current).toHaveCount(0)
			await expect(first).toHaveAttribute('aria-pressed', 'false')

			// 缩小真实窗口制造滚动，不注入页面内容或替换 IPC。
			await resizeV8Window(app, page, 900, 240)
			const sidebar = page.getByTestId('shell-sidebar')
			const titlebar = page.getByRole('banner')
			const scroll = page.getByTestId('shell-content-scroll')
			const scrollTop = () => scroll.evaluate((element) => element.scrollTop)
			const scrollLibrary = async () => {
				// 会话面板只覆盖右侧；从左侧可见内容区滚动。
				await scroll.hover({ position: { x: 12, y: 12 } })
				await page.mouse.wheel(0, 340)
				await expect.poll(scrollTop).toBeGreaterThan(0)
			}
			await expect(titlebar).toBeVisible()
			await expect(sidebar).toBeVisible()
			const fixedBounds = () =>
				Promise.all([
					titlebar.boundingBox(),
					sidebar.boundingBox(),
					library.boundingBox(),
				])
			const before = await fixedBounds()
			await scrollLibrary()
			expect(await fixedBounds()).toEqual(before)
			await first.scrollIntoViewIfNeeded()
			const beforeSelection = await scrollTop()
			expect(beforeSelection).toBeGreaterThan(0)
			await first.click()
			await expect(current).toContainText('雾港夜色')
			await expect(first).toHaveAttribute('aria-pressed', 'true')
			await expect(second).toHaveAttribute('aria-pressed', 'false')
			await expectLibrary()
			await expect.poll(scrollTop).toBe(beforeSelection)

			// 真实已登记的队列页与书库跨页，返回按钮和 Esc 都使用登记的父级。
			const openQueue = sidebar.getByRole('button', {
				name: '打开制作队列',
				exact: true,
			})
			await openQueue.click()
			await expect(page).toHaveURL(/#\/queue$/)
			await expect(
				page.getByRole('heading', { name: '制作队列', exact: true }),
			).toBeVisible()
			await page.getByRole('button', { name: '书库', exact: true }).click()
			await expectLibrary()
			await expect.poll(scrollTop).toBe(beforeSelection)
			await openQueue.click()
			await expect(page).toHaveURL(/#\/queue$/)
			await page.keyboard.press('Escape')
			await expectLibrary()
			await expect.poll(scrollTop).toBe(beforeSelection)

			// 700×500：只滚成员，固定的槽位和主题仍在侧栏内。
			await resizeV8Window(app, page, 700, 500)
			await sidebar.getByRole('button', { name: /空闲成员/ }).click()
			const crewScroll = sidebar.getByTestId('studio-crew-scroll')
			const slot = sidebar.getByTestId('shell-production-slot')
			const theme = sidebar.getByRole('tablist', { name: '主题' })
			await expect(crewScroll).toBeVisible()
			expect(
				await crewScroll.evaluate((el) => el.scrollHeight > el.clientHeight),
			).toBe(true)
			await expect(slot).toBeInViewport({ ratio: 1 })
			await expect(theme).toBeInViewport({ ratio: 1 })
			const fixedFooter = await Promise.all([
				slot.boundingBox(),
				theme.boundingBox(),
			])
			await crewScroll.hover()
			await page.mouse.wheel(0, 340)
			await expect
				.poll(() => crewScroll.evaluate((el) => el.scrollTop))
				.toBeGreaterThan(0)
			expect(
				await Promise.all([slot.boundingBox(), theme.boundingBox()]),
			).toEqual(fixedFooter)
			await shootMatrix(app, page, 'sidebar-small', {
				viewports: [{ width: 700, height: 500, label: '700' }],
			})

			// 放大视口，完整展示成员列表与会话面板两组截图。
			await resizeV8Window(app, page, 1440, 900)
			await shootMatrix(app, page, 'studio-crew')
			await current.getByRole('link', { name: '打开雾港夜色的作品页' }).click()
			await expect(page).toHaveURL(/#\/work$/)
			await expect(page.getByTestId('work-page')).toBeVisible()
			await page.keyboard.press('Escape')
			await expectLibrary()
			await sidebar.getByRole('button', { name: /制片/ }).click()
			await expect(session).toBeVisible()
			await expect(session.getByRole('heading', { name: /制片/ })).toBeVisible()
			await shootMatrix(app, page, 'project-chat')

			// 截图矩阵会改变可滚动范围，回到窄高窗口后再记录实际非零位置。
			await resizeV8Window(app, page, 900, 240)
			await scrollLibrary()
			const savedScroll = await scrollTop()
			await page.keyboard.press('Escape')
			await expect(session).toHaveCount(0)
			await expect(current).toContainText('雾港夜色')
			await expect(first).toHaveAttribute('aria-pressed', 'true')
			await expect(second).toHaveAttribute('aria-pressed', 'false')
			await expectLibrary()
			await expect.poll(scrollTop).toBe(savedScroll)
			await page.keyboard.press('Escape')
			await expect(current).toHaveCount(0)
			await expect(first).toHaveAttribute('aria-pressed', 'false')
			await expectLibrary()
			await expect.poll(scrollTop).toBe(savedScroll)
			await publishV8Chapter(page, fixture.workId)
		} finally {
			await app.close()
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
