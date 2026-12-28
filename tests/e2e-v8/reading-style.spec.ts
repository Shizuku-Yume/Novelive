import { expect, test } from '@playwright/test'
import {
	openInstalledSecondChapter,
	openPlay,
	openPlaytest,
} from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { setTheme } from './support/shoot'
import { onStudio } from './support/studio'

test('阅读风格 · 纸笺随作品取色，读完首章可直接确认并继续', async () => {
	test.setTimeout(300_000)
	await onStudio(
		test.info(),
		async (page, fixture, shot) => {
			const { workId } = fixture
			const { revision } = await callCreator(page, 'workSettings.get', {
				workId,
			})
			await callCreator(page, 'workSettings.save', {
				workId,
				revision,
				patch: { accent: '#903747' },
			})
			const reader = {
				fontSize: 28,
				dialogueOpacity: 0.85,
				textMillisecondsPerCharacter: 15,
			}
			await callCreator(page, 'config.update', {
				playerDefaults: { ...reader, dialogueStyle: 'soft' },
			})
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const player = page.locator('.play-root')
			const surface = player.locator('.play-player-surface')
			const name = surface.locator('.nl-player-name')
			const glyph = player.locator(':scope > span[aria-hidden="true"]:has(svg)')
			const finished = async () => {
				await expect(surface.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				// 文字可能先于演出结束；此时翻页只会快进演出。
				await expect(surface.locator('.nl-player-stage')).toHaveAttribute(
					'aria-busy',
					'false',
				)
			}
			const dialogue = async () => {
				await finished()
				await page.keyboard.press('PageDown')
				await expect(name).toBeVisible()
				await finished()
				await expect(glyph).toBeVisible()
			}
			const selectFrame = async (label: string) => {
				await button('设置').click()
				await page.getByRole('tab', { name: label, exact: true }).click()
				await button('返回游戏').click()
			}
			const underline = () =>
				name.evaluate((node) => getComputedStyle(node).borderBottomColor)
			await publishV8Chapter(page, workId, {
				artwork: true,
				onPlaytest: async () => {
					const chapterId = 'ch0001'
					const at = { workId, chapterId }
					const { chapter } = await callCreator(page, 'editor.snapshot', at)
					const key = {
						workId,
						kind: 'script' as const,
						ownerId: chapterId,
						baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
							.rows[0].revision,
					}
					await callCreator(page, 'crew.draft.put', {
						...key,
						content: {
							scenes: chapter.scenes.map(({ sceneId, sourceIds, nvs }) => ({
								sceneId,
								sourceIds,
								nvs: nvs.replace('你终于来了', '这是未应用的草稿'),
							})),
						},
					})
					await openPlaytest(page)
					await dialogue()
					await expect(surface).toContainText('这是未应用的草稿')
					await expect(button('确认本章')).toHaveCount(0)
					await page.keyboard.press('PageDown')
					await expect(player).toContainText('草稿试玩结束')
					await expect(button('确认本章')).toHaveCount(0)
					expect(
						(
							await callCreator(page, 'crew.items', { workId, status: 'open' })
						).items.some(
							(item) => item.decisionRef?.decisionKind === 'playtest',
						),
					).toBe(true)
					await shot('reading-draft-end', button('去剧本修改'))
					await button('去剧本修改').click()
					await expect(page.getByTestId('script')).toBeVisible()
					await callCreator(page, 'crew.draft.discard', key)
					await page
						.getByRole('button', { name: '制作台', exact: true })
						.first()
						.click()
					await openPlaytest(page)
					await expect(button('确认本章')).toBeVisible()
					await dialogue()
					const soft = await underline()
					await selectFrame('浅色纸笺')
					await expect(surface).toHaveAttribute('data-dialogue-style', 'paper')
					await setTheme(page, 'light')
					const paper = await underline()
					expect(paper).not.toBe(soft)
					await expect(glyph).toHaveCSS('color', paper)
					await setTheme(page, 'dark')
					await expect(name).toHaveCSS('border-bottom-color', soft)
					await expect(glyph).toHaveCSS('color', soft)
					await shot('reading-paper', name)
					await page.keyboard.press('PageDown')
					const card = player.locator('.play-end-card')
					const approve = card.getByRole('button', { name: '确认本章' })
					await expect(approve).toBeVisible()
					await expect(button('确认本章')).toHaveCount(1)
					await expect(card).toContainText('雨中的提灯')
					await shot('reading-approve', approve)
					await button('重新播放').click()
					await expect(player).toHaveAttribute('data-sentence-id', '0001')
					await dialogue()
					await page.keyboard.press('PageDown')
					await expect(approve).toBeVisible()
					await approve.click()
					await expect(button('确认本章')).toHaveCount(0)
				},
			})
			await expect(button('下一章已就绪，点击开始')).toBeVisible()
			await button('返回剧本').click()
			await openPlay(page)
			await expect(surface).toHaveAttribute('data-dialogue-style', 'paper')
			await expect(player).toHaveCSS('--work-accent', '#903747')
			await expect(surface.locator('.nl-player-text')).toHaveCSS(
				'font-size',
				'28px',
			)
			await dialogue()
			await shot('reading-reopen', name)
			await selectFrame('柔边通栏')
			await expect(surface).toHaveAttribute('data-dialogue-style', 'soft')
			await expect(
				player.getByTestId('chapter-title').locator('span'),
			).toHaveCSS('color', await underline())
			await shot('reading-soft', name)
			const line = surface.locator('[data-text-finished]')
			const sentence = await player.getAttribute('data-sentence-id')
			const frame = surface.locator('[data-kind="dialogue"]')
			const backdrop = () =>
				frame.evaluate((node) => getComputedStyle(node).backgroundImage)
			const plain = await backdrop()
			const title = page.getByRole('dialog', { name: '雾港夜色', exact: true })
			for (const [theme, label] of [
				['ink', '墨青'],
				['brass', '铜版'],
				['prism', '星辉'],
			] as const) {
				await button('设置').click()
				await page.getByRole('tab', { name: label, exact: true }).click()
				await expect(surface).toHaveAttribute('data-reading-theme', theme)
				await expect(title).toHaveCount(0)
				await button('预览标题').click()
				await expect(title).toHaveText('雾港夜色')
				await expect(frame).toHaveCSS('opacity', '0')
				await shot(`reading-${theme}-title`, title)
				if (theme === 'ink') await page.keyboard.press('Escape')
				else if (theme === 'brass') await page.keyboard.press('Enter')
				else await button('返回游玩设置').click()
				await expect(button('预览标题')).toBeFocused()
				await button('返回游戏').click()
				await expect(frame).toHaveCSS('opacity', '1')
				expect(await player.getAttribute('data-sentence-id')).toBe(sentence)
				expect(await backdrop()).not.toBe(plain)
				await expect(line).toHaveCSS('font-size', '28px')
				await expect(line).toHaveCSS(
					'font-weight',
					theme === 'brass' ? '400' : '500',
				)
				await expect(surface).toHaveCSS('--player-dialogue-opacity', '0.85')
				await shot(`reading-${theme}`, name)
			}
			await button('自动').click()
			await button('设置').click()
			await expect(button('预览标题')).toBeDisabled()
			await button('返回游戏').click()
			await button('自动').click()
			await selectFrame('浅色纸笺')
			await expect(surface).toHaveAttribute('data-dialogue-style', 'paper')
			expect(await backdrop()).toBe(plain)
			await expect(line).toHaveCSS('font-weight', '400')
			await selectFrame('柔边通栏')
			await expect(line).toHaveCSS('font-weight', '500')
			await selectFrame('默认')
			await expect(surface).not.toHaveAttribute('data-reading-theme')
			expect(await backdrop()).toBe(plain)
			await expect
				.poll(async () => {
					const config = await callCreator(page, 'config.get', {})
					return 'playerDefaults' in config && config.playerDefaults
				})
				.toMatchObject({ ...reader, dialogueStyle: 'soft' })
			await openInstalledSecondChapter(page, fixture, shot)
			await expect(player).toHaveCSS('--work-accent', '#903747')
			await expect(surface).toHaveAttribute('data-dialogue-style', 'soft')
			await dialogue()
			await selectFrame('浅色纸笺')
			await expect(surface).toHaveAttribute('data-dialogue-style', 'paper')
			await expect(glyph).toHaveCSS('color', await underline())
			await expect(button('确认本章')).toHaveCount(0)
		},
		undefined,
		{ libraryHost: true },
	)
})
