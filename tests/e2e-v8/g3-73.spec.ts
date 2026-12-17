import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import { callCreator } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('73 · 制作台直达缺配项，两道同职务检查可辨，临时故障耗尽后原地继续', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			page.setDefaultTimeout(12000)
			let requests = 0
			const server = createServer((request, response) => {
				request.resume()
				const status = [429, 503][Math.floor(requests++ / 3)]
				if (!status) return request.socket.destroy()
				response
					.writeHead(status, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: { message: '离线接口故障' } }))
			})
			server.listen(0, '127.0.0.1')
			await once(server, 'listening')
			try {
				const address = server.address()
				if (!address || typeof address === 'string')
					throw new Error('本机接口没有地址')
				const baseUrl = `http://127.0.0.1:${address.port}`
				const banner = page.getByTestId('preflight')
				const settings = banner.getByRole('button', { name: '前往设置' })
				const control = page.getByTestId('production-control')
				const board = page.getByTestId('chapter-board')
				await configureCrew(page, baseUrl)
				await callCreator(page, 'config.update', {
					assignments: { image: null },
				})
				await expect(banner).toContainText('配置图片模型')
				await expect(control).toHaveCount(0)
				await expect(
					callCreator(page, 'crew.start', { workId, autoStart: false }),
				).rejects.toThrow('settings/models/image')
				expect((await callCreator(page, 'crew.queue', {})).entries).toEqual([])
				await settings.click()
				await expect(page.getByTestId('settings')).toContainText('模型与供应商')
				await expect(page).toHaveURL(/settings\/models$/)
				await page.goBack()
				await expect(board).toBeVisible()
				await configureCrew(page, baseUrl)
				const role = { workId, role: 'reviewer' as const }
				const { revision } = await callCreator(
					page,
					'crew.roleSettings.get',
					role,
				)
				await callCreator(page, 'crew.roleSettings.save', {
					...role,
					revision,
					patch: { toolPermissions: { review_submit: false } },
				})
				await expect(banner).toContainText('交付工具')
				await expect(
					callCreator(page, 'crew.resume', { workId }),
				).rejects.toThrow('settings/crew/reviewer')
				await settings.click()
				await page.getByTestId('nav-role-reviewer').click()
				const toggle = page.getByRole('switch', {
					name: '提交审稿',
					exact: true,
				})
				await expect(toggle).toHaveAttribute('aria-checked', 'false')
				await toggle.click()
				await page
					.getByTestId('settings')
					.getByRole('button', { name: '保存', exact: true })
					.click()
				await expect
					.poll(
						async () =>
							(await callCreator(page, 'config.preflight', { workId })).ok,
					)
					.toBe(true)
				await page.goBack()
				await expect(control).toBeEnabled()
				const chapterId = (await callCreator(page, 'crew.chapters', { workId }))
					.rows[1].chapterId
				const checks = ['核对庭院上下文', '核对句尾节奏']
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'chapter',
					scopeId: chapterId,
					steps: [
						{
							stepId: 'chapter_write',
							role: 'writer',
							enabled: true,
							gate: 'auto',
						},
						...checks.map((requirement, i) => ({
							stepId: `check-${i}`,
							kind: 'custom_check' as const,
							role: 'reviewer' as const,
							gate: 'auto' as const,
							enabled: true,
							requirement,
						})),
						{
							stepId: 'chapter_review',
							role: 'reviewer',
							enabled: false,
							gate: 'auto',
						},
					],
				})
				await board.getByRole('button', { name: /雨中的提灯/ }).click()
				const chain = page.getByTestId('chapter-chain')
				await expect(
					chain.getByRole('button').filter({ hasText: /核对/ }),
				).toContainText(checks)
				await expect(chain).toContainText('已跳过')
				await shot('g3-73-chain')
				await chain.getByRole('button', { name: '讨论本章' }).click()
				const field = page.getByTestId('session-compose').getByRole('textbox')
				const timeline = page.getByTestId('timeline')
				const failures = [
					'模型请求过于频繁',
					'模型服务暂时不可用',
					'模型服务连接中断',
				]
				for (const [index, title] of failures.entries()) {
					const message = `检查第${index + 1}处用词`
					await field.fill(message)
					await field.press('Enter')
					await expect(timeline).toContainText(title)
					await expect(
						timeline.getByRole('button', { name: /^继续/ }),
					).toHaveCount(1)
					await expect(
						timeline.getByRole('button', { name: '核对本次请求' }),
					).toHaveCount(0)
					await expect(
						timeline.getByRole('button', { name: '这个成员的设置' }),
					).toHaveCount(0)
					const { sessions } = await callCreator(page, 'session.list', {
						workId,
						role: 'writer',
					})
					const session = sessions.find((s) => s.anchorId === chapterId)
					if (!session?.executionId) throw new Error('会话缺少本轮执行记录')
					const current = await callCreator(page, 'session.get', {
						workId,
						sessionId: session.sessionId,
					})
					const error = current.entries.findLast((e) => e.card?.error)
					expect(error?.card?.error?.execution?.executionId).toBe(
						session.executionId,
					)
					expect(error?.card?.error?.diagnostic?.attempts).toBe(3)
					expect(requests).toBe((index + 1) * 3)
				}
				await shot('g3-73-failures')
				await timeline.getByRole('button', { name: /换.*模型.*继续/ }).click()
				await expect(page.getByTestId('shell-session')).not.toContainText(
					'系统提示词',
				)
				await page.getByRole('button', { name: '返回会话' }).click()
				expect(requests).toBe(9)
			} finally {
				server.closeAllConnections()
				await server[Symbol.asyncDispose]()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
