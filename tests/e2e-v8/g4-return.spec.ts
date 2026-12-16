import { expect, test } from '@playwright/test'
import { openFollowingProjectChapter } from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('G4 78 · 从书库指定首章，跨章去剧本后回到原场原句', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			await publishV8Chapter(page, workId)
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const player = page.locator('.nl-player')
			const line = player.locator('.nl-player-text .nl-text-display')
			const script = page.getByTestId('script')
			const first = await callCreator(page, 'production.playerChapter', {
				workId,
				chapterId: 'ch0001',
			})
			await page.getByRole('link', { name: '书库' }).click()
			const card = page
				.getByTestId('library-book')
				.filter({ has: button('雾港夜色') })
			await card.getByText('简介与目录', { exact: true }).click()
			await card
				.getByText(first.chapter.title, { exact: true })
				.locator('../..')
				.getByRole('button', { name: '游玩', exact: true })
				.click()
			await expect(player).toHaveAttribute('data-chapter-id', 'ch0001')
			await expect(line).toContainText('夜色沉沉')
			await openFollowingProjectChapter(page, workId, shot)
			const second = await callCreator(page, 'production.playerChapter', {
				workId,
				chapterId: 'ch0002',
			})
			expect(second.publication?.playable).toBe(true)
			const mainline = {
				chapterId: second.chapter.chapterId,
				sceneId: second.chapter.sceneIds[0],
				sentenceId: '0002',
			}
			expect(second.script).toContain('我们出发吧')
			const nextLine = async (opening: string) => {
				await expect(line).toContainText(opening)
				await expect(player.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await page.keyboard.press('PageDown')
			}
			const verifyPosition = async (at: typeof mainline, text: string) => {
				await expect(player).toHaveAttribute('data-chapter-id', at.chapterId)
				await expect(player).toHaveAttribute('data-scene-id', at.sceneId)
				await expect(player).toHaveAttribute('data-sentence-id', at.sentenceId)
				await expect(line).toHaveText(text)
				await expect
					.poll(async () =>
						page.evaluate(
							async (id) =>
								(await window.novelive.host.progress?.load(id))?.mainline,
							workId,
						),
					)
					.toEqual(mainline)
			}
			const scriptLine = script.getByRole('textbox', {
				name: '第 2 行',
				exact: true,
			})
			await nextLine('清晨的阳光')
			await verifyPosition(mainline, '“我们出发吧。”')
			await button('去剧本').click()
			await expect(script).toContainText(second.chapter.title)
			await expect(scriptLine).toHaveValue('“我们出发吧。”')
			await expect
				.poll(() => page.evaluate(() => window.history.state.usr.position))
				.toEqual(mainline)
			await script.getByRole('button', { name: '返回', exact: true }).click()
			await verifyPosition(mainline, '“我们出发吧。”')

			// 重读不是主线：退回首章第二句后，返回必须恢复该句而不回写第二章的进度。
			await button('章节').click()
			await page
				.getByRole('button', { name: new RegExp(first.chapter.title) })
				.click()
			await nextLine('夜色沉沉')
			const reread = {
				chapterId: first.chapter.chapterId,
				sceneId: first.chapter.sceneIds[0],
				sentenceId: '0002',
			}
			await verifyPosition(reread, '“你终于来了。”')
			await button('去剧本').click()
			await expect(script).toContainText(first.chapter.title)
			await expect(scriptLine).toHaveValue('“你终于来了。”')
			await page.keyboard.press('Escape')
			await verifyPosition(reread, '“你终于来了。”')
			await expect(player).toHaveAttribute('data-mode', 'reread')
		},
		undefined,
		{ libraryHost: true },
	)
})
