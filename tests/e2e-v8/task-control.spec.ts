import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { kernelRequest, kernelSse, textSse } from '../fixtures/kernel-sse'
import { callCreator, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('W2 只改选段：引用、草稿、发送与相邻句', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const chapterId = 'ch0001'
		const scene = async () =>
			(await callCreator(page, 'editor.snapshot', { workId, chapterId }))
				.chapter.scenes[0]
		const before = await scene()
		const revision = (await callCreator(page, 'crew.chapters', { workId }))
			.rows[0].revision
		const previous = '你终于来了。'
		const replacement = '我一直在这里等你。'
		const instruction = '让这句台词听起来更温柔。'
		const imageRequests: string[] = []
		const calls: string[][] = []
		const pending = Promise.withResolvers<void>()
		const followUp = '说说你对这句的理解。'
		const followUpInputs: string[] = []
		const writer = createServer(async (req, res) => {
			const body = await text(req)
			if (req.url !== '/v1/chat/completions') {
				imageRequests.push(req.url ?? '')
				res.writeHead(404).end()
				return
			}
			const request = kernelRequest(JSON.parse(body))
			calls.push(request.tools)
			if (calls.length === 3) await pending.promise
			if (calls.length >= 4) followUpInputs.push(body)
			const reply =
				calls.length === 1
					? kernelSse('edit_scene', {
							chapterId,
							sceneId: before.sceneId,
							mode: 'replace_lines',
							edits: [{ lineId: '0002', newLine: `alice: ${replacement}` }],
						})
					: textSse('本次修改已提交。')
			res
				.writeHead(200, { 'content-type': 'text/event-stream' })
				.end(await reply.text())
		})
		try {
			writer.listen(0, '127.0.0.1')
			await once(writer, 'listening')
			const address = writer.address()
			if (!address || typeof address === 'string')
				throw new Error('No writer endpoint')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const panel = page.getByTestId('shell-session')
			const composer = panel.getByTestId('session-compose')
			const tab = (name: string) =>
				panel.getByRole('tab', { name, exact: true })
			await button('剧本').click()
			const line = page
				.getByTestId('script')
				.getByRole('textbox', { name: '第 2 行', exact: true })
			await expect(line).toHaveValue(previous)
			await line.click()
			await line.press('Control+a')
			await button('引用到对话').click()
			await expect(composer).toContainText(previous)
			await expect(tab('普通')).toHaveAttribute('aria-selected', 'true')
			const { session } = await callCreator(page, 'session.open', {
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chapterId,
			})
			const draft = async () =>
				(
					await callCreator(page, 'crew.draft.get', {
						workId,
						kind: 'session',
						ownerId: session.sessionId,
						baseRevision: 0,
					})
				).draft
			expect((await draft())?.content.authority).toBeUndefined()
			await composer
				.getByRole('button', { name: '移除定位焦点' })
				.last()
				.click()
			await expect(composer).not.toContainText(previous)
			await tab('只读').click()
			await expect
				.poll(async () => (await draft())?.content.authority)
				.toBe('read_only')
			await tab('不出图').click()
			await expect
				.poll(async () => (await draft())?.content.authority)
				.toBe('no_images')
			await page.keyboard.press('Escape')
			await expect(panel).toBeHidden()
			await button('选择第 2 行').click()
			await page
				.getByTestId('batch-lines')
				.getByRole('button', { name: '只改选段' })
				.click()
			await expect(tab('只改选段')).toHaveAttribute('aria-selected', 'true')
			await composer.getByRole('textbox').fill(instruction)
			const selection = {
				authority: 'selected_lines',
				text: instruction,
				citations: [
					{
						excerpt: previous,
						startOffset: 0,
						endOffset: previous.length,
						target: {
							kind: 'sentence',
							id: '0002',
							sceneId: before.sceneId,
							chapterId,
							revision,
						},
					},
				],
			}
			await expect
				.poll(async () => (await draft())?.content)
				.toMatchObject(selection)
			await page.keyboard.press('Escape')
			await expect(panel).toBeHidden()
			await button('讨论这一场').click()
			await expect(tab('只改选段')).toHaveAttribute('aria-selected', 'true')
			await expect(composer).toContainText(previous)
			await expect(composer.getByRole('textbox')).toHaveValue(instruction)
			await shot('task-control-selection', panel)
			await composer.getByRole('button', { name: '发送' }).click()
			const sent = panel
				.locator('[data-sender=user]')
				.filter({ hasText: instruction })
			await expect(sent).toContainText('本轮 · 只改选段')
			await expect(sent).toContainText(previous)
			await expect
				.poll(async () => (await scene()).nvs)
				.toBe(before.nvs.replace(previous, replacement))
			await expect(tab('普通')).toHaveAttribute('aria-selected', 'true')
			await expect(composer.getByRole('textbox')).toHaveValue('')
			await expect(composer).not.toContainText(previous)
			expect(await draft()).toBeNull()
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'session.get', {
								workId,
								sessionId: session.sessionId,
							})
						).session.status,
				)
				.not.toBe('running')
			const { entries } = await callCreator(page, 'session.get', {
				workId,
				sessionId: session.sessionId,
			})
			expect(entries.find((entry) => entry.text === instruction)).toMatchObject(
				{ ...selection, effectiveAt: 'now' },
			)
			expect(calls[0]).toContain('edit_scene')
			expect(imageRequests).toEqual([])
			await expect(line).toHaveValue(replacement)
			await expect(button('应用修改')).toBeDisabled()
			const updatedRevision = (
				await callCreator(page, 'crew.chapters', { workId })
			).rows[0].revision
			expect(updatedRevision).toBeGreaterThan(revision)
			await button('选择第 2 行').click()
			await page
				.getByTestId('batch-lines')
				.getByRole('button', { name: '只改选段' })
				.click()
			await expect(tab('只改选段')).toHaveAttribute('aria-selected', 'true')
			await expect(composer).toContainText(replacement)
			await expect
				.poll(async () => (await draft())?.content)
				.toMatchObject({
					authority: 'selected_lines',
					citations: [
						{
							excerpt: replacement,
							startOffset: 0,
							endOffset: replacement.length,
							target: {
								...selection.citations[0].target,
								revision: updatedRevision,
							},
						},
					],
				})
			await composer
				.getByRole('button', { name: '移除定位焦点' })
				.last()
				.click()
			await tab('普通').click()
			await button('选择第 2 行').click()
			await expect(composer).not.toContainText(replacement)
			await expect(button('选择第 2 行')).toHaveAttribute(
				'aria-pressed',
				'false',
			)
			await shot('task-control-sent', panel)
			await tab('只读').click()
			await composer.getByRole('textbox').fill('再读一遍，不要改。')
			await composer.getByRole('button', { name: '发送' }).click()
			await expect(tab('沿用')).toBeVisible()
			await expect(tab('不出图')).toBeDisabled()
			await shot('task-control-steer', panel)
			await tab('之后再做').click()
			await composer.getByRole('textbox').fill(followUp)
			await shot('task-control-follow-up', panel)
			await composer.getByRole('button', { name: '发送' }).click()
			await expect(
				panel.locator('[data-sender=user]').filter({ hasText: followUp }),
			).toContainText('之后再做 · 只读')
			pending.resolve()
			await expect(tab('普通')).toBeVisible()
			expect(followUpInputs).toHaveLength(1)
			expect(followUpInputs[0]).toContain(followUp)
			expect((await scene()).nvs).toBe(
				before.nvs.replace(previous, replacement),
			)
		} finally {
			pending.resolve()
			await writer[Symbol.asyncDispose]()
		}
	})
})
