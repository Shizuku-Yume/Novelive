import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { textSse } from '../fixtures/kernel-sse'
import { configureCrew, onStudio } from './support/studio'

test('编剧试写失败后重试成功，侧栏恢复空闲且能查看旧错误', async () => {
	await onStudio(test.info(), async (page, _fixture, shot) => {
		let reject = true
		const server = createServer(async (req, res) => {
			const body = await text(req)
			if (reject) {
				res
					.writeHead(400, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: { message: '试写请求未获接受' } }))
				return
			}
			const response = textSse(
				JSON.stringify(JSON.parse(body).messages[0]).includes('Writer notes')
					? '备料笔记：爱丽丝在门边发现钥匙，随后听到雨声。'
					: [
							'scene 旧校舍走廊',
							'source p0001-p0002',
							'',
							': 爱丽丝在门边发现了一把钥匙。 #aaaa',
							': 窗外的雨落在石阶上。 #bbbb',
						].join('\n'),
			)
			res
				.writeHead(200, { 'content-type': 'text/event-stream' })
				.end(await response.text())
		})
		try {
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('无法打开本地试写服务')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await page.getByRole('button', { name: '先看样片' }).click()
			const sample = page.getByTestId('sample-page')
			const start = sample.getByRole('button', { name: '生成样片' })
			const crew = page.getByTestId('studio-crew-scroll')
			await start.click()
			await expect(sample.getByRole('alert')).toBeVisible()
			await expect(crew).toContainText(/编剧\s*出错/)
			reject = false
			await start.click()
			await expect(sample.getByTestId('sample-stage')).toContainText('一把钥匙')
			await sample.getByRole('button', { name: '制作台', exact: true }).click()
			await crew.getByRole('button', { name: /空闲成员/ }).click()
			const writer = crew.getByRole('button', { name: /编剧.*空闲/ })
			await expect(writer).toBeVisible()
			await writer.click()
			const panel = page.getByTestId('shell-session')
			await panel.getByRole('button', { name: '切换会话' }).click()
			const history = panel.getByTestId('session-list')
			await expect(history.getByRole('button')).toHaveText([/已完成/, /出错/])
			await shot('crew-recovered', history)
			await history.getByRole('button', { name: /出错/ }).click()
			await expect(panel.getByTestId('timeline')).toContainText('HTTP 400')
		} finally {
			await server[Symbol.asyncDispose]()
		}
	})
})
