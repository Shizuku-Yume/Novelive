import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { installedProgressKey } from '@novelive/creator/contract'
import { emptyStage } from '@novelive/format/playback'
import { expect, type Page, test } from '@playwright/test'
import { packageProgressId } from '../../apps/desktop/src/save-data/package-writes'
import { hotPlayback } from './support/hot-playback'
import { withLibrary } from './support/library-window'
import { pictureServer } from './support/pictures'
import {
	openFollowingProjectChapter,
	openInstalledSecondChapter,
	openPlay,
	openPlaytest,
	publishProjectThroughGate,
} from './support/player-paths'
import {
	callCreator,
	createV8Project,
	installV8Work,
	publishV8Chapter,
} from './support/project'
import { onStudio } from './support/studio'

async function slotLayout(page: Page) {
	return page.locator('.play-save-grid').evaluate((grid) => {
		const { top, height } = grid.getBoundingClientRect()
		const frames = grid.querySelectorAll('.play-new-save, .play-save-thumb')
		return {
			top,
			height,
			frames: Array.from(frames, (frame) => {
				const { x, y, width, height } = frame.getBoundingClientRect()
				return { x, y, width, height }
			}),
		}
	})
}

async function checkSlots(page: Page) {
	const slots = page.locator('.play-save-slot')
	const pages = page.getByRole('navigation', { name: '存档分页' })
	await expect(slots).toHaveCount(6)
	await expect(pages).toBeInViewport({ ratio: 1 })
	const lastRow = await slots.evaluateAll((items) =>
		Math.max(...items.map((item) => item.getBoundingClientRect().bottom)),
	)
	expect(
		await pages.evaluate((item) => item.getBoundingClientRect().top),
	).toBeGreaterThan(lastRow)
	await expect(
		page.getByRole('button', { name: '返回游戏', exact: true }),
	).toBeVisible()
	await expect(
		page.getByRole('button', { name: '返回菜单', exact: true }),
	).toHaveCount(0)
}

test('从目录首章读完后进入故事，返回末句；未绑定工程只播放不入库', async () => {
	test.setTimeout(300_000)
	await withLibrary(async ({ page, root, pick, shot }) => {
		const { workId, projectDir } = await createV8Project(page, root)
		await publishV8Chapter(page, workId)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		await button('雾港夜色').first().click()
		await page
			.getByTestId('shell-current-work')
			.getByRole('link', { name: /作品页/ })
			.click()
		await page.getByRole('button', { name: /^游玩「第一章/ }).click()
		const player = page.locator('.nl-player')
		await expect(player).toHaveAttribute('data-chapter-id', 'ch0001')
		await button('自动').click()
		const next = button('下一章已就绪，点击开始')
		await expect(next).toBeVisible({ timeout: 45_000 })
		await next.click()
		await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
		const ending = page.getByRole('heading', { name: '全书完' })
		await expect(ending).toBeVisible({ timeout: 45_000 })
		const line = page.locator('.nl-text-display')
		await expect(line).toBeVisible()
		const last = await line.textContent()
		if (!last) throw new Error('末句丢失')
		await expect(button('进入故事')).toBeVisible()
		await shot('player-complete-story')
		const resume = async () => {
			await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
			await expect(player).toHaveAttribute('data-mode', 'main')
			await expect(line).toHaveText(last)
			await expect(page.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
		}
		const finish = async () => {
			await expect(page.getByRole('dialog')).toHaveCount(0)
			await expect(page.locator('.nl-player-stage')).toHaveAttribute(
				'aria-busy',
				'false',
			)
			await page.locator('.nl-player-stage canvas').click()
			await expect(ending).toBeVisible()
		}
		await button('进入故事').click()
		await expect(page.getByRole('radio', { name: '自己写一个' })).toBeVisible()
		await button('返回').click()
		await resume()
		// 目录在章末前被外部移动，不会发出书库变更事件。菜单中过去读到的书名不代表仍可打开。
		await button('菜单').click()
		await expect(page.getByRole('dialog')).toContainText('雾港夜色')
		await button('返回游戏').click()
		const moved = join(root, '移走的工程')
		await rename(projectDir, moved)
		await finish()
		expect(
			(await callCreator(page, 'library.list', {})).unreadable,
		).toContainEqual(expect.objectContaining({ workId }))
		await expect(button('进入故事')).toHaveCount(0)
		await rename(moved, projectDir)
		await button('菜单').click()
		await button('返回游戏').click()
		await expect(button('进入故事')).toBeVisible()
		await callCreator(page, 'library.remove', { workId })
		await expect(button('进入故事')).toHaveCount(0)
		await page.reload()
		await pick([projectDir], () => button('打开本地工程').click())
		await resume()
		await finish()
		await expect(button('进入故事')).toHaveCount(0)
		await expect(button('重新播放')).toBeVisible()
		await button('回到书库').click()
		await expect(page.getByTestId('library-page')).toBeVisible()
		expect(
			(await callCreator(page, 'library.list', {})).works,
		).not.toContainEqual(expect.objectContaining({ workId }))
	})
})

test('S24 S25 · B15 · 首章试玩、后续章与安装作品', async () => {
	test.setTimeout(300000)
	const info = test.info()

	await onStudio(
		info,
		async (page, fixture, shot, resize) => {
			page.setDefaultTimeout(20000)
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const stage = page.locator('.nl-player-stage')
			const player = page.locator('.nl-player')
			const secondLine = async () => {
				await expect(stage.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await page.keyboard.press('PageDown')
				await expect(player).toHaveAttribute('data-sentence-id', '0002')
			}
			await publishProjectThroughGate(page, fixture, shot)
			await button('返回剧本').click()
			await openPlay(page)
			await secondLine()
			await expect(button('问制作组')).toHaveCount(0)
			const saved = () =>
				page.evaluate(
					(id) => window.novelive.host.progress?.load(id),
					fixture.workId,
				)
			await expect
				.poll(async () => (await saved())?.mainline?.chapterId)
				.toBe('ch0001')
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			await shot('player')
			await button('菜单').click()
			await expect(button('返回书库')).toBeVisible()
			await shot('player-menu')
			await button('返回游戏').click()
			await button('隐藏').click()
			await expect(page.locator('.nl-player-overlay')).toBeHidden()
			await page.keyboard.press('Space')
			await expect(page.locator('.nl-player-overlay')).toBeVisible()
			await button('记录').click()
			const history = page.locator('.play-history-row')
			await expect(history.first()).toContainText('夜色沉沉')
			await expect(history.last()).toContainText('你终于来了')
			await shot('player-history')
			await page.keyboard.press('Escape')
			const narrowSlots = async (saved: boolean) => {
				const { width, height } = await page.evaluate(() => ({
					width: innerWidth,
					height: innerHeight,
				}))
				await button('存读档').click()
				await resize(640, 1080)
				expect(await page.evaluate(() => innerWidth)).toBe(640)
				await expect(button(saved ? '快速读档' : '快速存档')).toBeVisible()
				const slots = await slotLayout(page)
				await resize(width, height)
				await button('返回游戏').click()
				return slots
			}
			const beforeQuickSave = await narrowSlots(false)
			await button('快存').click()
			await expect
				.poll(async () =>
					(await saved())?.saves.some((entry) => entry.slot.kind === 'quick'),
				)
				.toBe(true)
			await expect(
				page.getByRole('status').filter({ hasText: '存档成功' }),
			).toBeVisible()
			expect(await narrowSlots(true)).toEqual(beforeQuickSave)
			await button('快读').click()
			await expect(
				page.getByRole('status').filter({ hasText: '读档完成' }),
			).toBeVisible()
			await expect(stage).toBeVisible()
			await button('存读档').click()
			await expect(page.getByAltText('快速存档缩略图')).toBeVisible()
			await expect(button('返回游戏')).toBeFocused()
			const sixth = button('存入存档 6')
			await expect(sixth).toHaveText('存档 6')
			const empty = await slotLayout(page)
			expect(empty.frames).toHaveLength(6)
			for (const { width, height } of empty.frames)
				expect(width / height).toBeCloseTo(16 / 9, 2)
			await sixth.click()
			await expect
				.poll(async () =>
					(await saved())?.saves.some(
						({ slot }) => slot.kind === 'manual' && slot.slot === 6,
					),
				)
				.toBe(true)
			await button('存读档').click()
			await expect(page.getByAltText('存档 6 缩略图')).toBeVisible()
			expect(await slotLayout(page)).toEqual(empty)
			const manual = page.locator('.play-save-slot').last()
			await expect(manual.locator('.play-save-title')).toHaveText(/^你终于来了/)
			await expect(manual.locator('.play-save-meta')).toContainText(
				'存档 6 · 第 1 章',
			)
			const read = manual.getByRole('button', { name: '读取', exact: true })
			const overwrite = manual.getByRole('button', { name: '覆盖保存' })
			await expect(read).toBeInViewport({ ratio: 1 })
			await expect(overwrite).toBeInViewport({ ratio: 1 })
			await shot('player-saves', undefined, () => checkSlots(page))
			await overwrite.press('Tab')
			const rename = manual.getByRole('button', { name: '重命名存档' })
			await expect(rename).toBeFocused()
			await expect(rename).toHaveCSS('opacity', '1')
			await rename.press('Tab')
			await expect(
				manual.getByRole('button', { name: '删除存档' }),
			).toBeFocused()
			const previousSize = await page.evaluate(() => ({
				width: innerWidth,
				height: innerHeight,
			}))
			await resize(1280, 720)
			await checkSlots(page)
			const loadSixth = button('读取存档 6')
			await loadSixth.press('Delete')
			const prompt = page.getByTestId('delete-slot')
			await expect(prompt).toContainText('删除「存档 6」？')
			await expect(prompt).toBeInViewport({ ratio: 1 })
			await expect(prompt.getByRole('button', { name: '取消' })).toBeFocused()
			await page.keyboard.press('Escape')
			await expect(prompt).toBeHidden()
			await expect(loadSixth).toBeFocused()
			await resize(previousSize.width, previousSize.height)
			await page.keyboard.press('Delete')
			await page
				.getByTestId('delete-slot')
				.getByRole('button', { name: '删除', exact: true })
				.click()
			await expect
				.poll(async () => (await saved())?.saves.map(({ slot }) => slot))
				.toEqual([{ kind: 'quick' }])
			const currentPage = page
				.getByRole('navigation', { name: '存档分页' })
				.getByRole('button', { name: '1', exact: true })
			await expect(currentPage).toBeFocused()
			await expect(button('重命名存档')).toHaveCount(1)
			await page.locator('.play-quicksave-strip').hover()
			await button('重命名存档').click()
			const nickname = page.getByLabel('存档名称')
			await nickname.fill('灯下')
			await nickname.press('Enter')
			await expect
				.poll(
					async () =>
						(await saved())?.saves.find((s) => s.slot.kind === 'quick')?.label,
				)
				.toBe('灯下')

			await expect(
				page.locator('.play-quicksave-strip .play-save-title'),
			).toHaveText('灯下')
			const firstPage = await slotLayout(page)
			await button('下一页').press('Enter')
			await expect(button('存入存档 7')).toHaveText('存档 7')
			expect(await slotLayout(page)).toEqual(firstPage)
			for (let index = 1; index < 10; index++) await button('下一页').click()
			await button('存入存档 61').click()
			await expect
				.poll(async () =>
					(await saved())?.saves.some(
						(entry) => entry.slot.kind === 'manual' && entry.slot.slot === 61,
					),
				)
				.toBe(true)
			await button('存读档').click()
			await expect(page.locator('.play-quicksave-strip')).toContainText('灯下')
			await button('快速读档').press('Delete')
			await expect(prompt).toContainText('删除「快速存档」？')
			await page
				.getByTestId('delete-slot')
				.getByRole('button', { name: '删除', exact: true })
				.click()
			await expect
				.poll(async () => (await saved())?.saves.map((s) => s.slot))
				.toEqual([{ kind: 'manual', slot: 61 }])
			await expect(prompt).toBeHidden()
			await expect(button('快速读档')).toHaveCount(0)
			await expect(currentPage).toBeFocused()
			await page.keyboard.press('Escape')
			await button('设置').click()
			const lighting = page.getByRole('switch', { name: '角色光照' })
			await expect(lighting).toBeChecked()
			await lighting.press('Space')
			await expect(lighting).not.toBeChecked()
			await expect(page.locator('.play-player-surface')).toHaveAttribute(
				'data-character-lighting',
				'false',
			)
			await page
				.getByRole('slider', { name: '自动播放倍率' })
				.press('ArrowRight')
			await expect
				.poll(async () => {
					const cfg = await callCreator(page, 'config.get', {})
					return (
						'playerDefaults' in cfg &&
						cfg.playerDefaults?.autoPlaySpeedMultiplier
					)
				})
				.toBe(1.25)
			const font = page.getByRole('slider', { name: '字号' })
			const opacity = page.getByRole('slider', { name: '对话框不透明度' })
			const size = Number(await font.inputValue())
			const alpha = Number(await opacity.inputValue())
			await font.press('ArrowRight')
			await opacity.press('ArrowLeft')
			const reading = page.getByRole('tablist', { name: '本作阅读风格' })
			await reading.getByRole('tab', { name: '墨青' }).click()
			await expect(button('预览标题')).toBeEnabled()
			await shot('player-reading-options', button('预览标题'))
			await button('预览标题').press('Enter')
			await expect(button('返回游玩设置')).toBeFocused()
			await page.keyboard.press('PageDown')
			await page.keyboard.press('Space')
			await expect(button('预览标题')).toBeFocused()
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			await page.getByRole('tab', { name: '浅色纸笺' }).click()
			await expect(reading).toHaveCount(0)
			await expect
				.poll(async () => {
					const cfg = await callCreator(page, 'config.get', {})
					return 'playerDefaults' in cfg && cfg.playerDefaults
				})
				.toMatchObject({
					autoPlaySpeedMultiplier: 1.25,
					fontSize: size + 1,
					dialogueOpacity: Math.round((alpha - 0.05) * 100) / 100,
					dialogueStyle: 'paper',
					characterLighting: false,
				})
			await shot('player-options')
			await button('进入全屏').click()
			await expect
				.poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
				.toBe(true)
			await button('退出全屏').click()
			await expect
				.poll(() => page.evaluate(() => Boolean(document.fullscreenElement)))
				.toBe(false)
			await page.keyboard.press('Escape')
			await button('章节').click()
			const directory = page.getByTestId('play-chapters')
			const activeScene = directory.locator(
				'button[data-scene-id][aria-current]',
			)
			const activeChapter = directory.locator(
				'button[aria-expanded][aria-current]',
			)
			await expect(
				directory.getByText('雾港夜色', { exact: true }),
			).toBeVisible()
			await expect(activeChapter).toHaveText('第一章 旧校舍走廊已读')
			await expect(activeScene).toContainText('雨夜走廊')
			await expect(page.getByTestId('play-chapters')).toContainText('已读')
			await expect(page.locator('.play-chapter-thumb')).toBeVisible()
			await shot('player-chapters')
			await page.keyboard.press('Escape')
			await button('返回作品页').click()
			await openPlaytest(page)
			await expect(player).toHaveAttribute('data-sentence-id', '0001')
			await expect(button('返回游玩设置')).toHaveCount(0)
			await button('设置').click()
			await page.getByRole('tab', { name: '柔边通栏' }).click()
			await expect(reading.getByRole('tab', { name: '墨青' })).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await button('返回游戏').click()
			await expect(stage.locator('.nl-player-text')).toHaveCSS(
				'font-family',
				/Noto Serif/,
			)
			await button('设置').click()
			await page.getByRole('tab', { name: '浅色纸笺' }).click()
			await button('返回游戏').click()
			await secondLine()
			const rect = await stage.boundingBox()
			await button('问制作组').click()
			await expect(button('关闭会话')).toBeVisible()
			await expect(page.getByTestId('shell-session')).toBeVisible()
			expect(await stage.boundingBox()).toEqual(rect)
			await expect(page.getByTestId('session-compose')).toContainText(
				'你终于来了',
			)
			const session = page.getByTestId('shell-session')
			await shot('player-chat', undefined, async (width) => {
				await expect(button('背景')).toBeVisible()
				await expect(button('立绘')).toBeVisible()
				await expect(button('菜单')).toBeEnabled()
				const tools = page.locator('.play-play-actions')
				const panelLeft = () =>
					session.evaluate((el) => el.getBoundingClientRect().left)
				const toolsRight = await tools.evaluate(
					(el) => el.getBoundingClientRect().right,
				)
				await expect.poll(async () => (await panelLeft()) - toolsRight).toBe(12)
				const menuRight = await button('菜单').evaluate(
					(el) => el.getBoundingClientRect().right,
				)
				expect(menuRight).toBeLessThan(await panelLeft())
				expect(menuRight).toBeLessThan(
					await page
						.locator('.nl-player-textbox')
						.evaluate((el) => el.getBoundingClientRect().right),
				)
				expect(await stage.boundingBox()).toMatchObject({ x: 0, width })
			})
			await button('立绘').click()
			await expect(button('立绘')).toHaveAttribute('aria-pressed', 'true')
			await expect(page.getByTestId('session-compose')).toContainText('立绘')
			await button('最大化').click()
			await expect(page.getByTestId('shell-session')).toHaveAttribute(
				'data-maximized',
				'true',
			)
			await shot('player-chat-max')
			await button('还原').click()
			await button('关闭会话').click()
			await expect(player).not.toHaveAttribute('data-producer-open', 'true')
			await button('问制作组').click()
			await expect(session).toBeVisible()
			await button('记录').click()
			await expect(session).toBeHidden()
			await expect(history.last()).toContainText('你终于来了')
			await button('返回游戏').click()
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			await button('去剧本').click()
			const script = page.getByTestId('script')
			await expect(script).toContainText('你终于来了')
			await expect
				.poll(() => page.evaluate(() => window.history.state?.usr?.position))
				.toMatchObject({ chapterId: 'ch0001', sentenceId: '0002' })
			await button('全屏试玩').click()
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			await openFollowingProjectChapter(page, fixture.workId, shot)
			await shot('player-hover', undefined, async () => {
				await expect(player.locator('.play-player-surface')).toHaveAttribute(
					'data-dialogue-style',
					'paper',
				)
				await expect(player).toHaveCSS('background-color', 'rgb(10, 14, 19)')
				await button('问制作组').hover()
				await expect(button('问制作组')).toHaveCSS(
					'color',
					'rgb(255, 255, 255)',
				)
				await button('菜单').hover()
				await expect(button('菜单')).toHaveCSS('color', 'rgb(10, 14, 19)')
				await button('问制作组').hover()
			})
			await button('返回剧本').click()
			await openPlay(page)
			await openFollowingProjectChapter(page, fixture.workId, shot)
			await button('章节').click()
			await expect(activeChapter).toContainText('第二章 雨中的提灯')
			await expect(activeScene).toContainText('晨光庭院')
			await directory.getByRole('button', { name: /旧校舍走廊/ }).click()
			await expect(player).toHaveAttribute('data-mode', 'reread')
			await expect(stage.locator('.nl-text-display')).toContainText('夜色沉沉')
			await expect(stage.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await page.keyboard.press('PageDown')
			await expect(player).toHaveAttribute('data-sentence-id', '0002')
			await button('章节').click()
			await expect(activeChapter).toContainText('第一章 旧校舍走廊')
			await expect(activeScene).toContainText('雨夜走廊')
			await shot('player-chapters-reread')
			await activeScene.click()
			await expect(player).toHaveAttribute('data-sentence-id', '0001')
			await expect(stage.locator('.nl-text-display')).toContainText('夜色沉沉')
			await expect(player).toHaveAttribute('data-mode', 'reread')
			expect((await saved())?.mainline?.chapterId).toBe('ch0002')
			await openInstalledSecondChapter(page, fixture, shot)
			await button('设置').click()
			await page.getByRole('tab', { name: '柔边通栏' }).click()
			await expect(reading.getByRole('tab', { name: '默认' })).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await expect(button('预览标题')).toHaveCount(0)
			await page.getByRole('tab', { name: '浅色纸笺' }).click()
			await button('返回游戏').click()
			await button('章节').click()
			await expect(
				directory.getByText('雾港夜色', { exact: true }),
			).toBeVisible()
			await expect(activeChapter).toContainText('第二章 雨中的提灯')
			await expect(activeScene).toContainText('晨光庭院')
			await shot('player-chapters-installed')
			await directory.getByRole('button', { name: /旧校舍走廊/ }).click()
			await expect(player).toHaveAttribute('data-chapter-id', 'ch0001')
			await expect(stage.locator('.nl-text-display')).toContainText('夜色沉沉')
			await expect(button('问制作组')).toHaveCount(0)
			await button('章节').click()
			await expect(activeScene).toContainText('雨夜走廊')
			await directory.getByRole('button', { name: /雨中的提灯/ }).click()
			await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
			await expect(stage.locator('.nl-text-display')).toContainText(
				'清晨的阳光',
			)
		},
		undefined,
		{ libraryHost: true },
	)
})

test('S43 · 只响应实际交付的当前发布和图层', async () => {
	await onStudio(
		test.info(),
		async (page, fixture, shot) => {
			page.setDefaultTimeout(20000)
			await publishV8Chapter(page, fixture.workId, { artwork: true })
			await openPlaytest(page)
			await hotPlayback(page, fixture.workId, shot)
			await expect(page.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await page.keyboard.press('PageDown')
			const ready = page.getByRole('button', {
				name: '下一章已就绪，点击开始',
				exact: true,
			})
			await expect(ready).toBeVisible()
			await shot('player-next-ready')
			await ready.click()
			await expect(page.locator('.nl-player')).toHaveAttribute(
				'data-chapter-id',
				'ch0002',
			)
		},
		undefined,
		{ libraryHost: true },
	)
})

test('等待下一章时选择的立绘不会带入新章会话', async () => {
	await onStudio(test.info(), async (page, { workId }) => {
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		await publishV8Chapter(page, workId, {
			artwork: true,
			onPlaytest: async () => {
				await openPlaytest(page)
				for (const sentence of ['0001', '0002']) {
					await expect(page.locator('.nl-player')).toHaveAttribute(
						'data-sentence-id',
						sentence,
					)
					await expect(page.locator('.nl-player-text')).toHaveAttribute(
						'data-text-finished',
						'true',
					)
					await page.keyboard.press('PageDown')
				}
				await expect(
					page.getByRole('heading', { name: /下一章.*雨中的提灯/ }),
				).toBeVisible()
				await button('问制作组').click()
				await button('立绘').click()
				const tools = page.getByRole('region', { name: '舞台图层' })
				await expect(tools.getByRole('button', { name: '画师' })).toBeVisible()
				const { items } = await callCreator(page, 'crew.items', {
					workId,
					status: 'open',
				})
				const ref = items.find(
					(item) => item.decisionRef?.decisionKind === 'playtest',
				)?.decisionRef
				if (!ref) throw new Error('缺少首章试玩确认')
				const { publicationId } = await callCreator(
					page,
					'workflow.publication',
					{ workId, chapterId: 'ch0001' },
				)
				if (!publicationId) throw new Error('未找到首章发布记录')
				await callCreator(page, 'session.proposal.resolve', {
					workId,
					proposalId: ref.proposalId,
					gateId: ref.gateId,
					itemId: ref.itemId,
					partId: ref.partId,
					target: ref.target,
					expectedRevision: ref.resultRevision,
					decision: 'approve',
					selection: { publicationId },
					decisionId: crypto.randomUUID(),
				})
				await expect(button('下一章已就绪，点击开始')).toBeVisible()
				await expect(tools.getByRole('button', { name: '画师' })).toHaveCount(0)
				await expect(
					tools.getByRole('button', { name: '美术监修' }),
				).toHaveCount(0)
				await tools.getByRole('button', { name: '编剧' }).click()
				await expect(page.getByTestId('session-compose')).toContainText(
					'雨中的提灯',
				)
			},
		})
	})
})

test('S47 R625 · 目录包不可玩，升级后查看和清理旧版存档', async () => {
	await onStudio(
		test.info(),
		async (page, { workId, projectDir }, shot) => {
			const { volumeId } = await callCreator(page, 'workflow.get', { workId })
			const pack = async (version: number) =>
				installV8Work(
					page,
					projectDir,
					workId,
					volumeId,
					join(dirname(projectDir), 'edition-' + version + '.novelive'),
					version === 1 ? undefined : 1,
				)
			const first = await pack(1)
			expect(first.book.playableCount).toBe(0)
			await page.getByRole('link', { name: '书库', exact: true }).click()
			const installed = page.getByRole('tab', {
				name: '导入的作品',
				exact: true,
			})
			await installed.click()
			const card = page
				.getByTestId('library-book')
				.filter({ hasText: first.book.title })
			await card.getByText('简介与目录').click()
			await expect(card.getByText('未发布')).toHaveCount(2)
			await expect(card.getByRole('button', { name: /游玩/ })).toHaveCount(0)
			await shot('player-directory-only')
			// Same historical fixture as install.spec: a real host slot pointing at a sentence retired in edition 2.
			const old = await page.evaluate(
				async ({ key, stage }) => {
					const progress = window.novelive.host.progress
					if (!progress) throw new Error('Missing progress store')
					const position = {
						chapterId: 'ch0001',
						sceneId: 'old-scene',
						sentenceId: 'old-line',
					}
					await progress.save(key, {
						mainline: position,
						read: [position],
						saves: [],
					})
					return progress.saveSlot(
						key,
						{ kind: 'manual', slot: 7 },
						{
							position,
							stage: {
								...stage,
								text: {
									kind: 'narration',
									content: [{ type: 'text', text: '潮声入梦。' }],
								},
							},
							active: [],
						},
						{ x: 0, y: 0, width: 160, height: 90 },
					)
				},
				{ key: installedProgressKey(workId, 1), stage: emptyStage() },
			)
			await publishV8Chapter(page, workId)
			const updated = await pack(2)
			expect(updated.book.version).toBe(2)
			const key = installedProgressKey(workId, 2)
			const legacy = () =>
				page.evaluate(
					(k) => window.novelive.host.progress?.listLegacy?.(k),
					key,
				)
			expect(await legacy()).toEqual([{ version: 1, saves: [old] }])
			await page.reload()
			await installed.click()
			await expect(card).toContainText('v2')
			await card.getByRole('button', { name: '开始游玩', exact: true }).click()
			await expect(page.locator('.nl-player-stage')).toBeVisible()
			await page.getByRole('button', { name: '快存', exact: true }).click()
			await expect(
				page.getByRole('status').filter({ hasText: '存档成功' }),
			).toBeVisible()
			await page.getByRole('button', { name: '存读档', exact: true }).click()
			const previous = page.getByRole('region', {
				name: '旧版本存档',
				exact: true,
			})
			const toggle = previous.getByRole('button', {
				name: '旧版本存档',
				exact: true,
			})
			await expect(toggle).toHaveAttribute('aria-expanded', 'false')
			await expect(previous.getByText(/潮声入梦/)).toBeHidden()
			const quick = page.getByRole('button', { name: '快速读档', exact: true })
			await expect(quick).toBeEnabled()
			await shot('player-active-saves', undefined, async () => {
				await checkSlots(page)
				await expect(toggle).toBeInViewport({ ratio: 1 })
				await expect(quick).toBeInViewport({ ratio: 1 })
			})
			await toggle.click()
			await expect(previous).toContainText('潮声入梦')
			await shot('player-legacy', previous)
			const mainline = () =>
				page.evaluate(
					async (k) => (await window.novelive.host.progress?.load(k))?.mainline,
					key,
				)
			const before = await mainline()
			expect(before?.chapterId).toBe('ch0001')
			await previous
				.getByRole('button', { name: '删除版本 1 的存档 7' })
				.click()
			await page
				.getByTestId('delete-legacy')
				.getByRole('button', { name: '删除', exact: true })
				.click()
			await expect.poll(legacy).toEqual([])
			await expect(previous).toBeHidden()
			expect(await mainline()).toEqual(before)
			await expect(quick).toBeEnabled()
			await quick.click()
			await expect(
				page.getByRole('status').filter({ hasText: '读档完成' }),
			).toBeVisible()
			expect(await mainline()).toEqual(before)
		},
		undefined,
		{ libraryHost: true },
	)
})

test('S41 · 首章背景失败耗尽后，用正式落盘的占位进入真实门禁', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			page.setDefaultTimeout(16000)
			const server = await pictureServer(page)
			try {
				server.rejectBackground = true
				const plan = await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					planRevision: plan.planRevision,
					manualChecks: { ...plan.manualChecks, firstChapter: true },
					steps: plan.steps
						.filter((s) => s.stepId === 'ch1_playtest')
						.map(({ stepId, role }) => ({
							stepId,
							role,
							enabled: true,
							gate: 'manual' as const,
							pauseAfter: true,
						})),
				})
				await callCreator(page, 'crew.start', { workId, autoStart: true })
				const at = { workId, chapterId: 'ch0001' }
				const publication = () => callCreator(page, 'workflow.publication', at)
				await expect.poll(publication, { timeout: 45000 }).toMatchObject({
					playable: true,
					published: true,
					placeholderIds: expect.arrayContaining(['corridor/day']),
					missingRefs: [],
				})
				const real = await callCreator(page, 'production.playerChapter', at)
				expect(real.publication).toEqual(await publication())
				const { asset } = await callCreator(page, 'bibleAssets.get', {
					workId,
					assetId: 'corridor/day',
				})
				expect(asset?.status).toBe('placeholder')
				if (!asset?.currentContent)
					throw new Error('Missing committed placeholder content')
				expect(
					real.registry.entries.find((row) => row.id === 'corridor/day')?.path,
				).toContain(asset.currentContent.contentId)
				await openPlaytest(page)
				const confirm = page.getByRole('button', {
					name: '确认本章',
					exact: true,
				})
				await expect(confirm).toBeVisible()
				await expect(page.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await page.keyboard.press('PageDown')
				await expect(page.locator('.nl-text-display')).toContainText(
					'你终于来了',
				)
				await expect(page.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await shot('review-play-placeholder')
				await confirm.click()
				await expect(confirm).toBeHidden()
				const items = () =>
					callCreator(page, 'crew.items', { workId, status: 'open' })
				await expect
					.poll(async () =>
						(await items()).items.some(
							(item) => item.decisionRef?.decisionKind === 'playtest',
						),
					)
					.toBe(false)
				// Automatic retry exhaustion keeps the classified failure item; 'placeholder' is the explicit user-action route.
				expect((await items()).items).toContainEqual(
					expect.objectContaining({
						sourceKind: 'asset_failure',
						status: 'open',
						blockingScope: 'none',
						target: expect.objectContaining({
							id: 'corridor/day',
							kind: 'asset',
						}),
					}),
				)
			} finally {
				await callCreator(page, 'crew.stop', { workId })
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})

test('已安装作品的继续游玩和目录均可进入损坏存档重建', async () => {
	test.skip(Boolean(process.env.NL_STUDIO_WEB), '验证原生 Electron 存档目录')
	await onStudio(test.info(), async (page, { workId, projectDir }, shot) => {
		await publishV8Chapter(page, workId)
		const { volumeId } = await callCreator(page, 'workflow.get', { workId })
		const { book } = await installV8Work(
			page,
			projectDir,
			workId,
			volumeId,
			join(dirname(projectDir), 'corrupt-save.novelive'),
		)
		expect(book.playableCount).toBeGreaterThan(0)
		const key = packageProgressId(book.workId)
		const hash = createHash('sha256').update(key).digest('hex')
		const folder = test
			.info()
			.outputPath('studio', 'profile', 'player-progress', hash)
		const path = join(folder, 'progress.json')
		const corrupt = Buffer.from(
			'{"mainline":null,"read":[],"saves":[],"legacySaves":[null]}',
		)
		await mkdir(folder, { recursive: true })
		await writeFile(path, corrupt)
		const backups = async () =>
			(await readdir(folder)).filter((name) =>
				name.startsWith('progress-corrupt-'),
			)
		const installed = () =>
			page.getByRole('tab', { name: '导入的作品', exact: true }).click()
		const card = page
			.getByTestId('library-book')
			.filter({ hasText: book.title })
		const rebuild = page.getByRole('button', {
			name: '备份并重建存档',
			exact: true,
		})
		await page.getByRole('link', { name: '书库', exact: true }).click()
		await installed()
		await card.getByRole('button', { name: '继续游玩', exact: true }).click()
		await expect(rebuild).toBeVisible()
		expect(await readFile(path)).toEqual(corrupt)
		expect(await backups()).toEqual([])
		await page.getByRole('link', { name: '返回书库', exact: true }).click()
		await installed()
		await card.getByText('简介与目录').click()
		await expect(
			card.getByText('存档已损坏。进入播放器后可备份并重建。'),
		).toBeVisible()
		await shot('installed-save-repair', card)
		await expect(card.getByText('尚未阅读', { exact: true })).toHaveCount(0)
		await card
			.getByRole('button', { name: '游玩', exact: true })
			.first()
			.click()
		await expect(rebuild).toBeVisible()
		expect(await readFile(path)).toEqual(corrupt)
		expect(await backups()).toEqual([])
		await rebuild.click()
		await expect(page.locator('.nl-player-stage')).toBeVisible()
		const files = await backups()
		expect(files).toHaveLength(1)
		expect(await readFile(join(folder, files[0]))).toEqual(corrupt)
		expect(JSON.parse(await readFile(path, 'utf8')).saves).toEqual([])
	})
})
