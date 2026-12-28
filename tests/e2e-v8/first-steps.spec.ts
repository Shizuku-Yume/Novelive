import { expect, test } from '@playwright/test'
import { picture } from './support/pictures'
import { callCreator } from './support/project'
import { configureCrew, localCrew, onStudio } from './support/studio'

test('系列中尚未编入剧本的插图也可重画，仅所属作品开放入口', async () => {
	await onStudio(test.info(), async (page, { workId, secondWorkId }) => {
		const redraw = page
			.getByTestId('studio')
			.getByRole('button', { name: '重画', exact: true })
		await expect(redraw).toHaveCount(0)
		await callCreator(page, 'bibleAssets.replaceUpload', {
			workId,
			assetId: 'cg-harbor',
			targetRevision: 0,
			anchorId: 'ch0002',
			kind: 'cg',
			dataBase64: (await picture('old-lighthouse')).toString('base64'),
		})
		const series = await callCreator(page, 'crew.series', { workId })
		const books = series.volumes.flatMap((v) => v.works)
		expect(books.find((w) => w.workId === secondWorkId)?.hasArtwork).toBe(false)
		await expect(redraw).toBeVisible()
		await redraw.click()
		await expect(page).toHaveURL(/#\/redraw$/)
	})
})

test('首次制作：空章保留讨论和优先制作，样片与正式制作分开，停机后就地继续', async () => {
	await onStudio(test.info(), async (page, { workId, secondWorkId }, shot) => {
		const studio = page.getByTestId('studio')
		const board = studio.getByTestId('chapter-board')
		const second = board.getByRole('button', { name: /雨中的提灯/ })
		const preflight = studio.getByTestId('preflight')
		await expect(
			preflight.getByRole('button', { name: '前往设置' }),
		).toBeVisible()
		await expect(
			studio.getByRole('button', { name: /重画|导出与分享/ }),
		).toHaveCount(0)
		await expect(studio.getByRole('tab', { name: '全部' })).toHaveCount(0)
		await second.press('Enter')
		const chapter = board.getByTestId('chapter-chain')
		await expect(
			chapter.getByRole('button', { name: '优先制作' }),
		).toBeEnabled()
		await expect(chapter).not.toContainText(/未开始|出图|重画本章|重做本章/)
		await shot('first-steps-preflight', chapter)
		await chapter.getByRole('button', { name: '讨论本章' }).press('Enter')
		const panel = page.getByTestId('shell-session')
		await expect(panel.getByTestId('session-compose')).toContainText(
			'雨中的提灯',
		)
		await page.keyboard.press('Escape')
		await expect(panel).toHaveCount(0)
		const crew = page.getByTestId('studio-crew-scroll')
		const idle = crew.getByRole('button', { name: /空闲成员/ })
		await expect(idle).toHaveAttribute('aria-expanded', 'false')
		await idle.press('Space')
		await crew.getByRole('button', { name: /导演/ }).press('Enter')
		await expect(panel.getByRole('heading')).toContainText('导演')
		await page.keyboard.press('Escape')
		await expect(panel).toHaveCount(0)
		await idle.press('Space')
		await second.press('Space')
		await expect(chapter).toHaveCount(0)

		const server = await localCrew(page)
		try {
			const first = studio.getByTestId('studio-first-steps')
			const sample = first.getByRole('button', { name: '先看样片' })
			const start = first.getByRole('button', { name: '开始制作' })
			await expect(start).toBeEnabled()
			await shot('first-steps-ready', first, async () => {
				await expect(start).toBeInViewport({ ratio: 1 })
				await expect(sample).toBeInViewport({ ratio: 1 })
			})
			await callCreator(page, 'config.update', { assignments: { image: null } })
			await expect(preflight).toContainText('配置图片模型')
			await expect(start).toHaveCount(0)
			await sample.press('Enter')
			await expect(
				page.getByTestId('sample-page').getByRole('combobox', { name: '章节' }),
			).toBeVisible()
			await page.keyboard.press('Escape')
			await expect(sample).toBeVisible()
			expect((await callCreator(page, 'crew.queue', {})).entries).toEqual([])
			expect(server.requests).toHaveLength(0)
			await configureCrew(page, server.baseUrl)
			await expect(start).toBeEnabled()
			for (const id of [workId, secondWorkId]) {
				await callCreator(page, 'crew.start', { workId: id, autoStart: false })
			}
			const slot = page.getByTestId('shell-production-slot')
			await callCreator(page, 'crew.stop', { workId })
			await expect(slot).toContainText('队列中有 2 部作品')
			await callCreator(page, 'crew.stop', { workId: secondWorkId })
			await expect(slot).toContainText('2 部作品已停止')
			const stopped = studio.getByTestId('studio-stopped')
			await expect(stopped).toContainText('停在「目录」')
			await expect(
				stopped.getByRole('button', { name: '继续制作' }),
			).toBeEnabled()
			await expect(sample).toHaveCount(0)
			await shot('first-steps-stopped', stopped)
		} finally {
			await server.close()
		}
	})
})
