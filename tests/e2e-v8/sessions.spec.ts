import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { callCreator } from './support/project'
import { configureCrew, localCrew, onStudio } from './support/studio'

test('C01 / R620 / S24 / B07 / B08：按对象讨论，草稿、附件和回执按会话归属', async () => {
	test.setTimeout(360000)
	await onStudio(test.info(), async (page, { workId, secondWorkId }, shot) => {
		const server = await localCrew(page)
		try {
			const board = page.getByTestId('chapter-board')
			const panel = page.getByTestId('shell-session')
			const timeline = panel.getByTestId('timeline')
			const composer = panel.getByTestId('session-compose')
			const field = composer.getByRole('textbox')
			const action = (name: string) =>
				panel.getByRole('button', { name, exact: true })
			const close = async () => {
				await page.keyboard.press('Escape')
				await expect(panel).toHaveCount(0)
			}
			const draft = async (ownerId: string, id = workId) =>
				(
					await callCreator(page, 'crew.draft.get', {
						workId: id,
						kind: 'session',
						ownerId,
						baseRevision: 0,
					})
				).draft
			const entry = async (sessionId: string) =>
				(await callCreator(page, 'session.get', { workId, sessionId })).entries
			await expect(page.getByTestId('preflight')).toHaveCount(0)
			const bounds = await board.boundingBox()
			await page
				.getByTestId('dock-compose')
				.getByRole('textbox')
				.fill('制作台草稿')
			await page.getByRole('button', { name: /空闲成员/ }).click()
			await page
				.getByTestId('studio-crew-scroll')
				.getByRole('button', { name: /制片/ })
				.click()
			await expect(field).toBeVisible()
			await expect(panel.getByRole('heading')).toContainText('制片')
			const producer = (
				await callCreator(page, 'session.list', { workId, role: 'producer' })
			).sessions[0]
			expect(producer).toMatchObject({
				workId,
				anchorKind: 'work',
				anchorId: workId,
			})
			const producerId = producer.sessionId
			expect(await board.boundingBox()).toEqual(bounds)
			await expect(page.locator('[aria-modal=true]')).toHaveCount(0)
			await expect(field).toHaveValue('制作台草稿')
			await field.fill('先整理本卷的建议')
			await expect
				.poll(async () => (await draft(producerId))?.content.text)
				.toBe('先整理本卷的建议')
			await action('这个成员的设置').click()
			const member = panel.getByTestId('member-settings')
			await member
				.getByRole('combobox', { name: '使用模型', exact: true })
				.selectOption({ label: '主模型' })
			await member
				.getByRole('combobox', { name: '使用模型 · 思考量' })
				.selectOption('high')
			await member.getByRole('button', { name: '保存' }).click()
			await expect(member).toContainText('已保存，下次请求生效')
			expect(
				(
					await callCreator(page, 'crew.roleSettings.get', {
						workId,
						role: 'producer',
					})
				).binding,
			).toEqual({ slot: 'main', thinkingLevel: 'high' })
			await shot('member-settings', member)
			await action('返回会话').click()
			await expect(field).toHaveValue('先整理本卷的建议')
			await field.press('Enter')
			await expect(timeline).toContainText('制片统筹已核对')
			await expect(timeline.locator('[data-sender=user]')).toContainText(
				'先整理本卷的建议',
			)
			await expect.poll(() => draft(producerId)).toBeNull()
			expect(
				(await entry(producerId)).some(
					(e) =>
						e.messageRole === 'assistant' && e.text?.includes('制片统筹已核对'),
				),
			).toBe(true)
			await expect(timeline.getByRole('button', { name: /撤销/ })).toHaveCount(
				0,
			)
			await close()
			await page.keyboard.press('Control+j')
			await expect(timeline).toContainText('制片统筹已核对')
			await expect(composer).toContainText('制作台')
			await action('移除定位焦点').click()
			await expect(composer).not.toContainText('制作台')
			await expect(action('引用')).toHaveCount(0)
			const reply = timeline
				.locator('[data-sender="assistant"] p')
				.filter({ hasText: '制片统筹已核对' })
			const point = await reply.evaluate((el) => {
				const range = document.createRange()
				const text = el.firstChild
				if (!text) throw new Error('没有回复正文')
				range.setStart(text, 2)
				range.setEnd(text, 4)
				const selection = window.getSelection()
				selection?.removeAllRanges()
				selection?.addRange(range)
				const rect = range.getBoundingClientRect()
				return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
			})
			await page.mouse.click(point.x, point.y, { button: 'right' })
			await page.getByRole('menuitem', { name: '引用' }).click()
			await expect(composer).toContainText('统筹')
			await expect(composer).not.toContainText('制片统筹已核对')
			await expect(field).toHaveValue('')
			await action('发送').click()
			await expect
				.poll(
					async () =>
						(await entry(producerId)).findLast((e) => e.messageRole === 'user')
							?.citations,
				)
				.toMatchObject([
					{
						excerpt: '统筹',
						startOffset: 2,
						endOffset: 4,
						target: { kind: 'session_entry' },
					},
				])
			await close()
			await board.getByRole('button', { name: /旧校舍走廊/ }).click()
			await page.getByRole('button', { name: '讨论本章' }).click()
			await field.fill('走廊里的钥匙')
			await close()
			await board.getByRole('button', { name: /雨中的提灯/ }).click()
			await page.getByRole('button', { name: '讨论本章' }).click()
			await expect(field).toBeVisible()
			const writer = (
				await callCreator(page, 'session.list', { workId, role: 'writer' })
			).sessions.find((s) => s.anchorId === 'ch0002')
			if (!writer) throw new Error('第二章未打开专属编剧会话')
			await expect(composer).toContainText('雨中的提灯')
			await field.fill('保留画框背面的线索')
			await expect
				.poll(async () => (await draft(writer.sessionId))?.content)
				.toMatchObject({
					focus: { chapterId: 'ch0002' },
					text: '保留画框背面的线索',
				})
			await action('展开输入框').click()
			const height = await panel.evaluate((el) => el.clientHeight)
			await expect
				.poll(() => composer.evaluate((el) => el.clientHeight))
				.toBeLessThanOrEqual(height / 2)
			await action('收起输入框').click()
			await shot('studio-writer-chat')
			const background = await panel.evaluate(
				(el) => getComputedStyle(el).backgroundColor,
			)
			await action('最大化').click()
			await expect(panel).toHaveAttribute('data-maximized', 'true')
			expect(
				await panel.evaluate((el) => getComputedStyle(el).backgroundColor),
			).toBe(background)
			await shot('studio-writer-chat-max')
			await action('还原').click()
			await action('切换会话').click()
			const history = panel.getByTestId('session-list')
			await expect(panel).toContainText('会话历史 · 2')
			await expect(history.getByRole('button')).toHaveText([
				/雨中的提灯/,
				/旧校舍走廊/,
			])
			await expect(
				history.getByTestId(`session-row-${producerId}`),
			).toHaveCount(0)
			await shot('sessions')
			await history.getByRole('button', { name: /旧校舍走廊/ }).click()
			await expect(field).toHaveValue('走廊里的钥匙')
			await action('切换角色').click()
			const roles = panel.getByTestId('session-roles')
			await expect(roles.getByRole('button')).toHaveCount(7)
			await roles.getByTestId('session-role-writer').getByRole('button').click()
			await expect(field).toHaveValue('走廊里的钥匙')
			await action('切换角色').click()
			await roles
				.getByTestId('session-role-producer')
				.getByRole('button')
				.click()
			await expect(timeline).toContainText('制片统筹已核对')
			await expect(field).toHaveValue('')
			expect((await draft(writer.sessionId))?.content.text).toBe(
				'保留画框背面的线索',
			)
			await close()
			await page.getByRole('button', { name: '讨论本章' }).click()
			await expect(field).toHaveValue('保留画框背面的线索')
			await field.fill('@制片 留下画框背面的线索')
			await expect(panel).toContainText('发给制片')
			await action('发送').click()
			await expect
				.poll(async () =>
					(await entry(producerId)).findLast((e) => e.messageRole === 'user'),
				)
				.toMatchObject({
					text: '留下画框背面的线索',
					focus: { chapterId: 'ch0002' },
				})
			await expect(panel.getByRole('heading')).toContainText('制片')
			await expect.poll(async () => draft(writer.sessionId)).toBeNull()
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'session.get', {
								workId,
								sessionId: producerId,
							})
						).session.status,
				)
				.toBe('done')
			await close()
			// S26–28: the original draft remains bound even as a second item is opened.
			await callCreator(page, 'crew.stop', { workId })
			await expect(page.getByTestId('studio-stopped')).toBeVisible()
			const propose = async (chapterId: string, reason: string) => {
				const result = await callCreator(page, 'crew.rework.propose', {
					workId,
					actionKind: 'redo_chapter',
					targets: [chapterId],
					reason,
				})
				const item = (
					await callCreator(page, 'crew.items', { workId, status: 'open' })
				).items.find((i) => i.proposalId === result.proposalId)
				if (!item?.decisionRef) throw new Error('返工决定未创建')
				return item.decisionRef
			}
			const a = await propose('ch0001', '重做走廊场景')
			const b = await propose('ch0002', '重做提灯场景')
			const cards = page.getByTestId('needs').getByRole('button')
			await expect(cards).toHaveCount(2)
			const needs = (
				await callCreator(page, 'crew.items', { workId, status: 'open' })
			).items
			await cards.nth(needs.findIndex((i) => i.itemId === a.itemId)).click()
			await expect(composer).toContainText('当前决定')
			await field.fill('第 2 张')
			await action('发送').click()
			await expect
				.poll(
					async () =>
						(await entry(producerId)).findLast((e) => e.messageRole === 'user')
							?.text,
				)
				.toBe('第 2 张')
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'session.get', {
								workId,
								sessionId: producerId,
							})
						).session.status,
				)
				.toBe('done')
			expect(
				(await callCreator(page, 'crew.item', { workId, itemId: a.itemId }))
					.status,
			).toBe('open')
			await close()
			await cards.nth(needs.findIndex((i) => i.itemId === a.itemId)).click()
			await expect(composer).toContainText('当前决定')
			await field.fill('同意执行这批返工')
			await expect
				.poll(async () => (await draft(producerId))?.content.decisionRef)
				.toEqual(a)
			await close()
			await cards.nth(needs.findIndex((i) => i.itemId === b.itemId)).click()
			await expect(field).toHaveValue('同意执行这批返工')
			expect((await draft(producerId))?.content.decisionRef).toEqual(a)
			await close()
			await page.getByRole('button', { name: '打开制作队列' }).click()
			await page.getByTestId('open-studio').click()
			await page.keyboard.press('Control+j')
			await expect(field).toHaveValue('同意执行这批返工')
			await action('发送').click()
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'crew.item', { workId, itemId: a.itemId }))
							.status,
				)
				.not.toBe('open')
			expect(
				(await callCreator(page, 'crew.item', { workId, itemId: b.itemId }))
					.status,
			).toBe('open')
			await expect(panel.getByTestId('receipt').first()).toContainText(
				'继续制作后执行',
			)
			await shot('sessions-oral', panel.getByTestId('receipt').first())
			await close()
			await board.getByRole('button', { name: /雨中的提灯/ }).click()

			await page.keyboard.press('Control+j')
			await expect(field).toHaveValue('')
			const image = await sharp({
				create: { width: 48, height: 32, channels: 3, background: '#245171' },
			})
				.png()
				.toBuffer()
			const paste = () =>
				field.evaluate((node, base64) => {
					const data = new DataTransfer()
					data.items.add(
						new File(
							[Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0))],
							'harbor.png',
							{ type: 'image/png' },
						),
					)
					node.dispatchEvent(
						new ClipboardEvent('paste', {
							clipboardData: data,
							bubbles: true,
							cancelable: true,
						}),
					)
				}, image.toString('base64'))
			await paste()
			await action('图片附件').click()
			await expect(page.getByRole('dialog').getByRole('img')).toBeVisible()
			await shot('sessions-preview')
			await page.keyboard.press('Escape')
			await action('移除图片').click()
			await expect
				.poll(async () => (await draft(producerId))?.content.attachmentPaths)
				.toEqual([])
			await paste()
			await expect(action('图片附件')).toBeVisible()
			await action('发送').click()
			await expect
				.poll(
					async () =>
						(await entry(producerId)).findLast((e) => e.messageRole === 'user')
							?.attachments?.length,
				)
				.toBe(1)
			await expect.poll(() => draft(producerId)).toBeNull()
			await close()
			await page.getByRole('button', { name: '讨论本章' }).click()
			await expect(field).toBeVisible()
			await paste()
			await page
				.getByTestId('studio')
				.getByText('第二卷 海港灯影', { exact: true })
				.first()
				.click()
			await expect(panel).toHaveCount(0)
			await expect(page.getByTestId('shell-current-work')).toContainText(
				'海港灯影',
			)
			await expect
				.poll(
					async () =>
						(await draft(writer.sessionId))?.content.attachmentPaths?.length,
				)
				.toBe(1)
			expect((await draft(writer.sessionId))?.content.focus?.chapterId).toBe(
				'ch0002',
			)
			await page.keyboard.press('Control+j')
			await expect(field).toHaveValue('')
			const other = (
				await callCreator(page, 'session.list', {
					workId: secondWorkId,
					role: 'producer',
				})
			).sessions[0]
			expect(await draft(other.sessionId, secondWorkId)).toBeNull()
			await expect(composer.getByRole('img', { name: '图片附件' })).toHaveCount(
				0,
			)

			// R620 / S33: block a real local HTTP request to exercise interruption.
			let reject = 0
			let requestCount = 0
			const gate = createServer((request, response) => {
				requestCount++
				request.resume()
				if (reject)
					response
						.writeHead(reject, { 'content-type': 'application/json' })
						.end(
							JSON.stringify({
								error: {
									type: 'invalid_request_error',
									message: '请求不符合模型要求。',
								},
							}),
						)
			})
			gate.listen(0, '127.0.0.1')
			await once(gate, 'listening')
			const address = gate.address()
			if (!address || typeof address === 'string')
				throw new Error('离线端点未就绪')
			const local = await localCrew(page, 'http://127.0.0.1:' + address.port)
			try {
				await field.fill('核对第二卷制作计划')
				await field.press('Enter')
				await expect(action('停止会话')).toBeVisible()
				await field.fill('再看看第二章')
				await field.press('Enter')
				const reread = () =>
					callCreator(page, 'session.get', {
						workId: secondWorkId,
						sessionId: other.sessionId,
					})
				await expect
					.poll(
						async () =>
							(await reread()).entries.findLast(
								(e) => e.text === '再看看第二章',
							)?.effectiveAt,
					)
					.toBe('next_turn')
				await action('停止会话').click()
				await expect
					.poll(async () => (await reread()).session.status)
					.toBe('interrupted')
				await expect(action('继续这次工作')).toBeVisible()
				await shot('sessions-stopped')
				reject = 400
				await field.fill('单独检查这轮')
				await field.press('Enter')
				await expect
					.poll(async () => (await reread()).session.status)
					.toBe('error')
				// A rejected parameter is not a transport interruption. Never silently resend it.
				await expect(timeline).toContainText('HTTP 400')
				const rejected = (await reread()).session
				expect(requestCount).toBe(2)
				await expect(action('继续这次工作')).toHaveCount(0)
				reject = 401
				await field.fill('只恢复明确拒绝的这一轮')
				await field.press('Enter')
				await expect
					.poll(async () => {
						const { session } = await reread()
						return (
							session.status === 'error' &&
							session.tailEntryId !== rejected.tailEntryId
						)
					})
					.toBe(true)
				const failed = (await reread()).session
				await expect(timeline).toContainText('只恢复明确拒绝的这一轮')
				const previous = (await entry(producerId)).map((row) => row.entryId)
				await shot('sessions-error')
				await configureCrew(page, server.baseUrl)
				await action('继续这次工作').click()
				await expect
					.poll(async () => (await reread()).session.status)
					.toBe('done')
				expect((await reread()).session.executionId).not.toBe(
					failed.executionId,
				)
				expect((await entry(producerId)).map((row) => row.entryId)).toEqual(
					previous,
				)
				await expect(action('继续这次工作')).toHaveCount(0)
			} finally {
				gate.closeAllConnections()
				await gate[Symbol.asyncDispose]()
				await local.close()
			}
		} finally {
			await server.close()
		}
	})
})

test('新建同角色会话，切回时各自保留草稿和定位', async () => {
	await onStudio(test.info(), async (page) => {
		const panel = page.getByTestId('shell-session')
		const field = panel.getByTestId('session-compose').getByRole('textbox')
		const action = (name: string | RegExp) =>
			panel.getByRole('button', { name })
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /雨中的提灯/ })
			.click()
		await page.getByRole('button', { name: '讨论本章' }).click()
		await field.fill('画框背后的线索')
		await action('切换会话').click()
		await action('新建会话').click()
		await expect(field).toBeFocused()
		await expect(field).toHaveValue('')
		await expect(action('移除定位焦点')).toHaveCount(0)
		await field.fill('另一条故事线')
		await action('切换会话').click()
		await expect(action(/新会话/)).toHaveAttribute('aria-current', 'true')
		await action(/雨中的提灯/).click()
		await expect(field).toHaveValue('画框背后的线索')
		await expect(panel.getByTestId('session-compose')).toContainText(
			'雨中的提灯',
		)
		await action('切换会话').click()
		await action(/新会话/).click()
		await expect(field).toHaveValue('另一条故事线')
	})
})
