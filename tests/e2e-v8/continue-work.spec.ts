import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buffer } from 'node:stream/consumers'
import { projectFiles } from '@novelive/format/model'
import { expect, test } from '@playwright/test'
import { kernelRequest, kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

for (const mode of ['auto', 'manual', 'switch'] as const)
	test(`接续 ${mode}：断流自动恢复或耗尽后在原会话继续`, async () => {
		test.setTimeout(180_000)
		await onStudio(test.info(), async (page, { workId, projectDir }, shot) => {
			const childTask = '定位提灯的原文并给出出处'
			const evidence = '核读结论：提灯是本章现有道具。'
			const saved = '接续测试目录摘要'
			const firstPrompt = '核读并保存本卷的提灯脉络'
			const secondPrompt = '在原会话继续核对提灯'
			const firstAnswer = '核读和目录已保存。'
			const secondAnswer = '接续完成，提灯仍是同一件道具。'
			const count = {
				delegate: 0,
				read: 0,
				child: 0,
				write: 0,
				auto: 0,
				exhausted: 0,
			}
			const unexpected: string[] = []
			const requestKeys: string[] = []
			let allowContinuation = false
			const server = createServer(async (req, res) => {
				try {
					expect(req.url).toBe('/v1/chat/completions')
					const key = req.headers['idempotency-key']
					if (typeof key !== 'string' || !key)
						throw new Error('请求缺少独立编号')
					requestKeys.push(key)
					const payload = JSON.parse((await buffer(req)).toString())
					const { body, tools, text } = kernelRequest(payload)
					const results =
						body.messages?.filter((message) => message.role === 'tool') ?? []
					const user = body.messages?.findLast(
						(message) => message.role === 'user',
					)
					const current = JSON.stringify(user?.content)
					let reply: Response
					if (current?.includes(secondPrompt)) {
						count.exhausted++
						if (!allowContinuation) {
							res.writeHead(503, {
								'content-type': 'application/json',
								'retry-after': '0',
							})
							res.end(
								JSON.stringify({
									error: { message: 'Temporary fixture failure' },
								}),
							)
							return
						}
						if (mode === 'switch') expect(payload.model).toBe('备用文字')
						reply = textSse(secondAnswer)
					} else if (current?.includes(childTask)) {
						if (!results.length) {
							count.read++
							expect(tools).toContain('source_read')
							reply = kernelSse('source_read', {
								chapterId: 'ch0001',
								offset: 0,
								limit: 50,
							})
						} else {
							count.child++
							reply = textSse(evidence)
						}
					} else if (current?.includes(firstPrompt)) {
						if (!results.length) {
							count.delegate++
							expect(tools).toContain('crew_delegate')
							reply = kernelSse('crew_delegate', {
								tasks: [
									{ task: childTask, summary: '提灯核读', chapterId: 'ch0001' },
								],
							})
						} else if (results.length === 1) {
							count.write++
							expect(text).toContain(evidence)
							expect(tools).toContain('bible_write')
							reply = kernelSse('bible_write', {
								collection: 'outline',
								entry: {
									overview: saved,
									chapters: [
										{ chapterId: 'ch0001', progress: '整理提灯的来历。' },
									],
									summary: saved,
								},
							})
						} else {
							count.auto++
							expect(text).toContain(evidence)
							expect(results).toHaveLength(2)
							if (count.auto === 1) {
								res.writeHead(200, { 'content-type': 'text/event-stream' })
								const partial = {
									choices: [
										{
											index: 0,
											delta: { role: 'assistant', content: '未完成的回复' },
											finish_reason: null,
										},
									],
								}
								res.write(`data: ${JSON.stringify(partial)}\n\n`, () =>
									res.destroy(),
								)
								return
							}
							reply = textSse(firstAnswer)
						}
					} else {
						throw new Error('离线模型收到不属于本旅程的请求')
					}
					res.writeHead(reply.status, { 'content-type': 'text/event-stream' })
					res.end(Buffer.from(await reply.arrayBuffer()))
				} catch (error) {
					unexpected.push(String(error))
					res.writeHead(400).end()
				}
			})
			server.listen(0, '127.0.0.1')
			try {
				await once(server, 'listening')
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('本地离线模型未监听')
				await configureCrew(page, `http://127.0.0.1:${address.port}`)
				await page.getByRole('button', { name: /空闲成员/ }).click()
				await page
					.getByTestId('studio-crew-scroll')
					.getByRole('button', { name: /资料员/ })
					.click()
				const panel = page.getByTestId('shell-session')
				const timeline = panel.getByTestId('timeline')
				const field = panel.getByTestId('session-compose').getByRole('textbox')
				const send = async (text: string) => {
					await field.fill(text)
					await panel.getByRole('button', { name: '发送', exact: true }).click()
				}
				const session = (
					await callCreator(page, 'session.list', { workId, role: 'archivist' })
				).sessions[0]
				if (!session) throw new Error('未打开资料员会话')
				const read = () =>
					callCreator(page, 'session.get', {
						workId,
						sessionId: session.sessionId,
					})
				const children = () =>
					callCreator(page, 'session.list', {
						workId,
						linkedSessionId: session.sessionId,
					})
				const pending = async () =>
					(await callCreator(page, 'crew.items', { workId, status: 'open' }))
						.items

				const bibleWrites = () => {
					using db = new DatabaseSync(join(projectDir, projectFiles.database), {
						readOnly: true,
					})
					return db
						.prepare(
							"SELECT count(*) AS n FROM proposal WHERE session_id=? AND action_kind='bible_write:outline'",
						)
						.get(session.sessionId)?.n
				}
				if (mode === 'auto') {
					await send(firstPrompt)
					await expect.poll(() => count.auto).toBeGreaterThanOrEqual(1)
					expect(unexpected).toEqual([])
					await shot('continue-work-first-disconnect')
					await expect(
						timeline.getByText(firstAnswer, { exact: true }),
					).toHaveCount(1)
					expect(count).toEqual({
						delegate: 1,
						read: 1,
						child: 1,
						write: 1,
						auto: 2,
						exhausted: 0,
					})
					expect((await children()).sessions).toHaveLength(1)
					expect(
						(await read()).entries.filter(
							(entry) => entry.text === firstPrompt,
						),
					).toHaveLength(1)
					expect(bibleWrites()).toBe(1)
					const { volumeId } = await callCreator(page, 'workflow.get', {
						workId,
					})
					const file = join(projectDir, projectFiles.skeleton(volumeId).path)
					expect(JSON.parse(await readFile(file, 'utf8')).overview).toBe(saved)
					expect(new Set(requestKeys).size).toBe(6)
					await expect(timeline).not.toContainText('未完成的回复')
					expect(unexpected).toEqual([])
					await shot('continue-work-auto-recovered')
					return
				}

				const previous = new Set((await pending()).map((item) => item.itemId))
				await send(secondPrompt)
				await expect
					.poll(async () => (await read()).session.status)
					.toBe('error')
				expect(count.exhausted).toBe(3)
				await panel.getByRole('button', { name: '恢复详情' }).click()
				await expect(panel).toContainText('供应商：本地离线模型')
				await expect(panel).toContainText('模型：离线文字')
				await panel.getByRole('button', { name: '恢复详情' }).click()
				const action = panel.getByRole('button', { name: /^继续/ })
				await expect(action).toBeVisible()
				if (mode === 'manual') await shot('continue-work-exhausted')
				const blocked = (await pending()).filter(
					(item) => !previous.has(item.itemId),
				)
				allowContinuation = true
				if (mode === 'switch') {
					const config = await callCreator(page, 'config.get', {})
					if ('configError' in config) throw new Error('未加载测试模型')
					const { id, name, baseUrl, format, compat, models } =
						config.providers[0]
					await callCreator(page, 'config.update', {
						providers: [
							{
								id,
								name,
								baseUrl,
								format,
								compat,
								apiKey: 'local-w4',
								models: [
									...models,
									{ ...models[0], id: 'backup-text', name: '备用文字' },
								],
							},
						],
					})
					await panel.getByRole('button', { name: '切换模型后继续' }).click()
					const form = panel.getByTestId('member-settings')
					await form
						.getByRole('combobox', { name: '使用模型', exact: true })
						.selectOption({ label: '本地离线模型 · 备用文字' })
					await shot('continue-work-switch')
					await form.getByRole('button', { name: '切换模型后继续' }).click()
				} else await action.click()
				await expect(
					timeline.getByText(secondAnswer, { exact: true }),
				).toHaveCount(1)
				await expect(action).toHaveCount(0)
				expect(count).toEqual({
					delegate: 0,
					read: 0,
					child: 0,
					write: 0,
					auto: 0,
					exhausted: 4,
				})
				expect(
					(await read()).entries.filter((entry) => entry.text === secondPrompt),
				).toHaveLength(1)
				await expect
					.poll(async () => {
						const open = new Set((await pending()).map((item) => item.itemId))
						return blocked.filter((item) => open.has(item.itemId))
					})
					.toEqual([])
				expect(unexpected).toEqual([])
				expect(new Set(requestKeys).size).toBe(4)
				await shot(`continue-work-${mode}-recovered`)
			} finally {
				server.closeAllConnections()
				await server[Symbol.asyncDispose]()
			}
		})
	})
