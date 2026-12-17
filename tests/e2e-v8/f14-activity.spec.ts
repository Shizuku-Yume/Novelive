import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('画风库读取只留一条折叠活动，展开显示真实缩略图，重开仍可读', async () => {
	await onStudio(
		test.info(),
		async (page) => {
			let calls = 0
			const server = createServer(async (req, res) => {
				req.resume()
				const answer =
					++calls === 1
						? kernelSse('assets_read', { action: 'list_styles', query: '海风' })
						: textSse('画风已核对。')
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await answer.text())
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('离线服务没有分配端口')
				await configureCrew(page, `http://127.0.0.1:${address.port}`)
				const style = await callCreator(page, 'styleLibrary.create', {
					name: '晨曦海风',
				})
				const bytes = await sharp({
					create: {
						width: 480,
						height: 320,
						channels: 3,
						background: '#41798b',
					},
				})
					.png()
					.toBuffer()
				await callCreator(page, 'styleLibrary.uploadReference', {
					styleId: style.id,
					fileName: 'sample.png',
					bytesBase64: bytes.toString('base64'),
				})
				await page.getByRole('button', { name: /空闲成员/ }).click()
				await page
					.getByTestId('studio-crew-scroll')
					.getByRole('button', { name: /制片/ })
					.click()
				const panel = page.getByTestId('shell-session')
				const field = panel.getByTestId('session-compose').getByRole('textbox')
				await field.fill('看看画风库')
				await field.press('Enter')
				const timeline = panel.getByTestId('timeline')
				const row = timeline
					.getByTestId('session-activity')
					.filter({ hasText: '查看画风库' })
				async function inspect() {
					await expect(
						timeline.getByText('画风已核对。', { exact: true }),
					).toHaveCount(1)
					await expect(row).toHaveCount(1)
					await expect(row.getByRole('button')).toHaveAttribute(
						'aria-expanded',
						'false',
					)
					await expect(timeline).not.toContainText('晨曦海风')
					await row.getByRole('button').click()
					await expect(row).toContainText('晨曦海风')
					const picture = row.locator('img')
					await picture.click()
					const preview = page.getByRole('dialog').locator('img')
					await expect(preview).toHaveJSProperty('naturalWidth', 480)
					await expect(preview).toHaveJSProperty(
						'src',
						await picture.evaluate((img: HTMLImageElement) => img.src),
					)
					await page.keyboard.press('Escape')
					await expect(preview).toHaveCount(0)
					await expect(picture).toBeVisible()
					await expect(timeline).not.toContainText(
						/assets_read|list_styles|sample\.png/,
					)
				}
				await inspect()
				await page.keyboard.press('Escape')
				await expect(panel).toHaveCount(0)
				await page.keyboard.press('Control+j')
				await inspect()
				expect(calls).toBe(2)
			} finally {
				server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
