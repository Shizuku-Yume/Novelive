import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { isProducerUpdate } from '../fixtures/crew-decisions'
import { kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, localCrew, onStudio } from './support/studio'

test('F24 · 展示成果、查找并重显制片原卡，不重开制作', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }) => {
			const production = await localCrew(page)
			const items = () => callCreator(page, 'crew.items', { workId })
			try {
				await callCreator(page, 'crew.start', { workId, autoStart: true })
				await expect
					.poll(async () => (await items()).items[0]?.decisionRef?.decisionKind)
					.toBe('outline')
			} finally {
				await production.close()
			}
			const before = await items()
			const { itemId, proposalId } = before.items[0]
			if (!proposalId) throw new Error('没有目录提案')
			const replies = [
				kernelSse('crew_show_card', {
					action: 'result',
					title: '审稿小结',
					summary: '保留伏笔。',
					fields: [{ label: '线索', value: '门边的钥匙' }],
				}),
				kernelSse('crew_show_card', { action: 'list' }),
				kernelSse('crew_show_card', { action: 'reopen', itemId, proposalId }),
				textSse('已列出原审阅。'),
			]
			const requests: string[] = []
			const server = createServer(async (req, res) => {
				const body = (await buffer(req)).toString()
				// 制片会在流程停下时自己说一句，和这里的对话无关。
				const update = isProducerUpdate(body)
				if (!update) requests.push(body)
				const reply = update ? textSse('目录等你确认。') : replies.shift()
				if (!reply) {
					res.writeHead(500).end()
					return
				}
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await reply.text())
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const addr = server.address()
				if (!addr || typeof addr === 'string') throw new Error('离线回放未启动')
				await configureCrew(page, `http://127.0.0.1:${addr.port}`)
				await page.getByRole('button', { name: /空闲成员/ }).click()
				const reviewer = page
					.getByTestId('studio-crew-scroll')
					.getByRole('button', { name: /审稿/ })
				await reviewer.click()
				const panel = page.getByTestId('shell-session')
				const input = panel.getByTestId('session-compose').getByRole('textbox')
				await input.fill('请发卡展示审稿小结，再打开目录审阅。')
				await input.press('Enter')
				await expect(panel).toContainText('已列出原审阅。')
				expect(requests[2]).toContain(proposalId)
				const cards = panel.getByTestId('member-card')
				await expect(cards).toHaveCount(2)
				await expect(cards.first()).toContainText('门边的钥匙')
				await expect(panel).not.toContainText(
					/crew_show_card|itemId|proposalId|[a-f0-9]{8}-[a-f0-9-]{27,}/,
				)
				await page.keyboard.press('Escape')
				await expect(panel).toHaveCount(0)
				await reviewer.click()
				await expect(cards).toHaveCount(2)
				await cards.getByRole('button', { name: '查看原卡' }).click()
				await expect(
					panel.locator(`[data-proposal-id="${proposalId}"]`),
				).toBeVisible()
				expect(await items()).toEqual(before)
				expect(requests).toHaveLength(4)
			} finally {
				server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
