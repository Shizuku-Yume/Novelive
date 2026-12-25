import { expect, test } from '@playwright/test'
import {
	openFollowingProjectChapter,
	openPlaytest,
} from './support/player-paths'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('G4 78 · 从书库指定首章，正式游玩与试玩各走各的进度', async () => {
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
			await verifyPosition(mainline, '我们出发吧。')
			// 正式游玩只管看，没有制作入口。
			for (const name of ['问制作组', '去剧本'])
				await expect(button(name)).toHaveCount(0)
			await button('返回作品页').click()
			await expect(page.getByTestId('work-page')).toBeVisible()

			// 试玩停在哪句，去剧本和回来就在哪句；读者的进度不动。
			await openPlaytest(page)
			await nextLine('夜色沉沉')
			const place = {
				chapterId: first.chapter.chapterId,
				sceneId: first.chapter.sceneIds[0],
				sentenceId: '0002',
			}
			await verifyPosition(place, '你终于来了。')
			await button('去剧本').click()
			await expect(script).toContainText(first.chapter.title)
			await expect(scriptLine).toHaveValue('你终于来了。')
			await button('全屏试玩').click()
			await verifyPosition(place, '你终于来了。')
			await button('返回剧本').click()
			await expect(script).toBeVisible()
		},
		undefined,
		{ libraryHost: true },
	)
})
