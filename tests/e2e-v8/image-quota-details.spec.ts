import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

for (const current of [false, true]) {
	const scenario = current ? '当前失败长原文' : '历史失败'
	const prefix = current ? 'image-quota-current' : 'image-quota'
	test(`图片额度 · 画师失败卡可展开脱敏原文，重开作品仍可读 · ${scenario}`, async () => {
		await onStudio(test.info(), async (page, { workId }, shot) => {
			let images = 0
			let turns = 0
			const message = current
				? `Your daily image quota is exhausted. Affected model: ${'long-model-'.repeat(8)}end.`
				: 'Your daily image quota is exhausted.'
			const privateTail = current ? 'Basic dXNlcjpwYXNz' : 'relay:8443'
			const server = createServer(async (req, res) => {
				req.resume()
				if (req.url === '/v1/chat/completions') {
					turns++
					// 第二轮保持等待，用户停止会话后，刚落盘的图片失败仍是当前执行的尾卡。
					if (current && turns === 2) return
					const response =
						turns === 1
							? kernelSse('art_paint', {
									assetId: 'main_visual',
									kind: 'main-visual',
									subject: '雨夜的港湾',
									pose: '远景',
									mood: '平静',
								})
							: textSse('已停止绘制。')
					res
						.writeHead(200, { 'content-type': 'text/event-stream' })
						.end(await response.text())
					return
				}
				if (
					req.url !== '/v1/images/generations' &&
					req.url !== '/v1/images/edits'
				) {
					res.writeHead(404).end()
					return
				}
				images++
				res.writeHead(429, { 'content-type': 'application/json' }).end(
					JSON.stringify({
						error: {
							code: 'insufficient_quota',
							type: 'billing_error',
							message: `${message} ${privateTail}`,
							request: { prompt: 'private-sample' },
						},
					}),
				)
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('离线服务没有分配端口')
				await configureCrew(page, `http://127.0.0.1:${address.port}`)
				const panel = page.getByTestId('shell-session')
				const timeline = panel.getByTestId('timeline')
				const painter = page
					.getByTestId('studio-crew-scroll')
					.getByRole('button', { name: /画师/ })
				async function openPainter() {
					await expect(page.getByTestId('chapter-board')).toBeVisible()
					if (!(await painter.isVisible()))
						await page.getByRole('button', { name: /空闲成员/ }).click()
					await painter.click()
					await expect(panel.getByRole('heading')).toContainText('画师')
				}
				await openPainter()
				const field = panel.getByTestId('session-compose').getByRole('textbox')
				await field.fill('请画一张雨夜港湾的主视觉。')
				await field.press('Enter')
				await expect.poll(() => images).toBe(1)
				const { sessions } = await callCreator(page, 'session.list', {
					workId,
					role: 'painter',
				})
				const target = { workId, sessionId: sessions[0].sessionId }
				if (current) {
					await expect.poll(() => turns).toBe(2)
					await panel.getByRole('button', { name: '停止会话' }).click()
				}
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'session.get', target)).session.status,
					)
					.not.toBe('running')
				const toggle = timeline.getByRole('button', {
					name: current ? '图片服务详情' : '历史失败：资产绘制未通过',
					exact: true,
				})
				async function inspect(step: string) {
					const { entries } = await callCreator(page, 'session.get', target)
					const card = entries.find(
						(entry) => entry.card?.kind === 'asset_preview' && entry.card.error,
					)?.card
					expect(card?.summary).not.toContain(message)
					expect(card?.error?.diagnostic).toEqual({
						providerCode: 'insufficient_quota',
						providerType: 'billing_error',
						providerMessage: message,
					})
					expect(JSON.stringify(entries)).not.toMatch(
						/private-sample|local-w4|Basic|dXNlcjpwYXNz|relay:8443|127\.0\.0\.1/,
					)
					await expect(toggle).toHaveAttribute('aria-expanded', 'false')
					if (step === 'first') await shot(`${prefix}-summary`, toggle)
					await toggle.click()
					await expect(toggle).toHaveAttribute('aria-expanded', 'true')
					await expect(
						timeline.getByText('错误代码：insufficient_quota'),
					).toBeVisible()
					await expect(
						timeline.getByText('错误类型：billing_error'),
					).toBeVisible()
					const original = timeline.getByText(`服务原文：${message}`)
					await expect(original).toBeVisible()
					await expect(timeline.getByText(/HTTP 429/)).toHaveCount(1)
					await shot(`${prefix}-details-${step}`, original, async () => {
						expect(
							await original.evaluate(
								(element) => element.scrollWidth <= element.clientWidth,
							),
						).toBe(true)
					})
				}
				await inspect('first')
				await page.keyboard.press('Escape')
				await expect(panel).toHaveCount(0)
				const { works } = await callCreator(page, 'library.list', {})
				const work = works.find((entry) => entry.workId === workId)
				if (!work) throw new Error('书库中没有测试作品')
				await page.evaluate(() => {
					location.hash = '/'
				})
				await page.reload()
				await page
					.getByRole('button', { name: work.title, exact: true })
					.first()
					.click()
				await page.getByTestId('open-studio').click()
				await openPainter()
				await inspect('reopened')
				expect(images).toBe(1)
			} finally {
				server.closeAllConnections()
				await server[Symbol.asyncDispose]()
			}
		})
	})
}
