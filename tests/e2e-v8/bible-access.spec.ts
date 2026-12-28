import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('设定集 · 长角色表查别名，核对出处后回到原档案', async () => {
	await onStudio(test.info(), async (page, { workId }, shot, resize) => {
		await resize(1280, 800)
		const bible = page.getByTestId('bible')
		const main = bible.getByTestId('bible-main')
		const index = bible.getByTestId('bible-index')
		const reader = page.locator('[data-testid=reader]:visible')
		const tab = (name: string) => page.getByRole('tab', { name, exact: true })
		const openBible = page.getByRole('button', { name: '设定集', exact: true })
		await openBible.click()
		await expect(main).toContainText('当前范围内暂无记录。')
		await expect(bible.getByRole('button', { name: '搜索角色' })).toHaveCount(0)
		await page.getByRole('button', { name: '制作台', exact: true }).click()
		await expect(page.getByTestId('chapter-board')).toBeVisible()

		const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
			workId,
		})
		const chosen = items[1]
		const cast = Array.from('沈林周许叶方陆程').flatMap((surname) =>
			['明远', '清和', '知夏', '望舒'].map((name) => surname + name),
		)
		const entries = cast.map((name, i) => ({
			id: `cast${String(i + 1).padStart(2, '0')}`,
			name,
			major: i === 0,
			costumes:
				i === 0
					? [
							{ id: 'coat', name: '制服', description: '深蓝色值班制服。' },
							{
								id: 'blanket',
								name: '毛毯',
								description: '一条灰白格毛毯裹住双腿。',
								eventOnly: true,
							},
						]
					: undefined,
			identity: '旧校舍值班员',
			aliases: name === '程望舒' ? ['提灯人'] : [],
			status: 'confirmed',
			firstSeenChapter: chosen.chapterId,
			evidence:
				name === '程望舒'
					? [{ chapterId: chosen.chapterId, paragraphId: chosen.paragraphId }]
					: undefined,
		}))
		const replies = [
			kernelSse('bible_write', { collection: 'character', entries }),
			textSse('已核对值班名单。'),
		]
		const server = createServer(async (req, res) => {
			req.resume()
			const reply = replies.shift()
			if (!reply) return res.writeHead(500).end()
			res
				.writeHead(200, { 'Content-Type': 'text/event-stream' })
				.end(await reply.text())
		})
		try {
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('离线模型未启动')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			const { session } = await callCreator(page, 'session.open', {
				workId,
				role: 'archivist',
				anchorKind: 'import',
				anchorId: chosen.anchor.importId,
				origin: 'user',
			})
			await callCreator(page, 'session.send', {
				workId,
				sessionId: session.sessionId,
				text: '核对值班名单。',
			})
			await expect
				.poll(async () => {
					const turn = await callCreator(page, 'session.get', {
						workId,
						sessionId: session.sessionId,
					})
					return turn.entries.at(-1)?.text
				})
				.toBe('已核对值班名单。')
		} finally {
			await server[Symbol.asyncDispose]()
		}

		await openBible.click()
		await expect(main.getByRole('heading', { name: '沈明远' })).toBeVisible()
		await tab('造型与表情').click()
		const section = (name: string) =>
			main.getByRole('heading', { name, exact: true }).locator('..')
		await expect(section('还没画的造型')).toContainText('值班制服')
		await expect(section('还没画的造型')).not.toContainText('毛毯')
		await expect(section('仅用于事件插画')).toContainText('灰白格毛毯')
		await shot('bible-event-costume', main)
		await resize(1280, 800)
		await page.keyboard.press('Control+f')
		const search = bible.getByRole('searchbox', { name: '搜索角色' })
		await expect(search).toBeFocused()
		await search.fill('不在名单上')
		await expect(index.getByRole('status')).toHaveText('未找到匹配的角色。')
		await search.fill('提灯人')
		const row = index.getByRole('button', { name: /程望舒/ })
		await expect(row).toBeVisible()
		await tab('原文').click()
		await tab('角色').click()
		await expect(search).toHaveValue('提灯人')
		await row.press('Enter')
		await expect(search).toHaveValue('')
		await expect(row).toBeFocused()
		await expect(row).toBeInViewport({ ratio: 1 })
		await expect(row).toHaveAttribute('aria-pressed', 'true')
		const heading = main.getByRole('heading', { name: '程望舒' })
		await expect(heading).toBeVisible()
		await tab('档案').click()
		await expect(main).toContainText('提灯人')
		const origin = main.getByTestId('source-link').first()
		await origin.press('Enter')
		const mark = reader.locator('mark')
		await expect(mark).toHaveText(chosen.text)
		await expect(mark).toBeFocused()
		await shot('bible-access-evidence', undefined, async () => {
			await expect(mark).toBeInViewport({ ratio: 1 })
		})
		await resize(1280, 800)
		await page.keyboard.press('Escape')
		await expect(origin).toBeFocused()
		await expect(heading).toBeVisible()
		await shot('bible-access-return', undefined, async () => {
			await expect(row).toBeInViewport({ ratio: 1 })
			await expect(origin).toBeInViewport({ ratio: 1 })
			await expect(
				bible.getByRole('button', { name: '让制作组改' }),
			).toBeInViewport({ ratio: 1 })
		})
		const offset = await index.evaluate((el) => el.scrollTop)
		expect(offset).toBeGreaterThan(0)
		await tab('原文').click()
		await expect(tab('原文')).toBeFocused()
		await expect(reader).toContainText(chosen.text)
		await reader.getByRole('button', { name: '出处索引' }).click()
		const evidence = reader.getByRole('button', { name: '设定依据 程望舒' })
		await evidence.press('Enter')
		await expect(mark).toBeFocused()
		await page.keyboard.press('Escape')
		await expect(evidence).toBeFocused()
		await page.keyboard.press('Escape')
		await expect(tab('角色')).toBeFocused()
		await expect(heading).toBeVisible()
		await expect(tab('档案')).toHaveAttribute('aria-selected', 'true')
		expect(await index.evaluate((el) => el.scrollTop)).toBe(offset)
		await main.getByText('旧校舍值班员', { exact: true }).evaluate((el) => {
			const range = document.createRange()
			range.selectNodeContents(el)
			const selection = document.getSelection()
			selection?.removeAllRanges()
			selection?.addRange(range)
		})
		await expect(page.getByTestId('bible-selection')).toBeVisible()
		await index.getByRole('button', { name: /程知夏/ }).press('Enter')
		await expect(main.getByRole('heading', { name: '程知夏' })).toBeVisible()
		await expect(page.getByTestId('bible-selection')).toBeHidden()
		await bible.getByRole('button', { name: '让制作组改' }).click()
		await expect(page.getByTestId('shell-session')).toContainText('程知夏')
		await page.keyboard.press('Escape')
		await tab('世界与术语').click()
		await tab('原文').click()
		await reader.getByRole('button', { name: '返回', exact: true }).click()
		await expect(tab('世界与术语')).toBeFocused()
		await expect(tab('世界与术语')).toHaveAttribute('aria-selected', 'true')
	})
})
