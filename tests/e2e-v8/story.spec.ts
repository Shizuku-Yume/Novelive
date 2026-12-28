import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import type { RunState } from '../../packages/ui/src/features/story/run'
import { textSse } from '../fixtures/kernel-sse'
import { callCreator, installV8Work, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('走进故事：私下赴约，流中断后从眼前这一句接上，回退爽约后旧线仍可读取', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const { roles } = await callCreator(page, 'story.world', { workId })
		const actor = roles[0]
		const invitation = `我们约个时间吧。我还在等${actor.name}。`
		const { promise: stream, resolve: openStream } =
			Promise.withResolvers<ServerResponse>()
		let phase: 'start' | 'interrupt' | 'offline' | 'resume' | 'branch' = 'start'
		const turns: string[] = []
		const server = createServer(async (req, res) => {
			const body = (await buffer(req)).toString()
			if (body.includes('只重写这一句')) {
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await textSse('[保留原句]').text())
				return
			}
			if (!body.includes('#可以')) {
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await textSse('无').text())
				return
			}
			if (phase === 'offline') {
				res
					.writeHead(400, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: { message: '渡口暂时失联' } }))
				return
			}
			turns.push(body)
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			if (phase === 'interrupt') {
				phase = 'offline'
				const frame = await textSse(
					'旁白：门边有人点亮一盏灯。\n#得 未读的船票：排队中的变动\n旁白：船已经驶离码头。\n',
				).text()
				res.write(`${frame.split('\n\n')[0]}\n\n`)
				openStream(res)
				return
			}
			const text =
				phase === 'start'
					? `1：「约在几点？」\n卖花人：花已经包好了。\n#在 1\n#标 在这里等${actor.name}\n#可以 明早|今晚|听说过${actor.name}吗？`
					: phase === 'resume'
						? '旁白：门边有人点亮一盏灯。\n旁白：我看见一张写着时辰的纸条。\n#得 约定纸条：写着时辰\n#可以 收好|等等|回头'
						: `旁白：等候的人独自离开。\n#完 ${actor.name}是否来过仍无确证。\n#可以 往前|回头|停步`
			res.end(await textSse(text).text())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('离线模型未启动')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await page
				.getByTestId('shell-current-work')
				.getByRole('link', { name: /作品页/ })
				.click()
			await page.getByRole('button', { name: '进入故事' }).click()
			await page.getByRole('radio', { name: '自己写一个' }).click()
			await page.getByTestId('story-scene').first().click()
			const line = page.getByTestId('story-line')
			const input = page.getByRole('textbox', { name: '说话或行动' })
			const panel = page.getByTestId('story-panel')
			const review = page.getByRole('button', { name: '回看与现状' })
			const options = page.getByTestId('story-options')
			const send = async (text: string) => {
				await input.fill(text)
				await page.getByRole('button', { name: '发送', exact: true }).click()
			}
			const listen = () =>
				expect(async () => {
					if (!(await options.isVisible())) await line.click()
					await expect(options).toBeVisible({ timeout: 300 })
				}).toPass()
			await expect(line.locator('p')).not.toBeEmpty()
			await send(invitation)
			await expect(line).toContainText('约在几点？')
			await expect(line.locator('strong')).not.toHaveText(/^P?\d+$/)
			await listen()
			await review.click()
			await panel.getByText('人物', { exact: true }).click()
			await expect(panel.getByText('卖花人', { exact: true })).toBeVisible()
			await expect(panel.getByText(/在场 · /)).toHaveCount(1)
			await expect(panel.getByRole('listitem').first()).toContainText('在场')
			await shot('story-no-portrait-guest', panel)
			await panel.getByText('现状', { exact: true }).click()
			await expect(panel).toContainText(`在这里等${actor.name}`)
			await expect(panel).toContainText(invitation)
			await panel.getByText('走过的线', { exact: true }).click()
			await expect(panel).toContainText(invitation)
			await panel.getByText('回看', { exact: true }).click()
			await page.keyboard.press('Escape')
			await expect(options).toContainText(`听说过${actor.name}吗？`)
			const audience = page.getByRole('combobox', { name: '说给谁听' })
			await audience.selectOption(actor.characterId)
			await shot('story-private-choice', audience)
			phase = 'interrupt'
			await send('今晚按约赴会。')
			await expect(line).toContainText('门边有人点亮一盏灯。')
			;(await stream).destroy()
			await expect(page.getByRole('alert')).toBeVisible({ timeout: 30000 })
			await page.getByRole('button', { name: '换个开局' }).click()
			await expect(page.getByTestId('story-resume')).toBeVisible()
			const { runs } = await callCreator(page, 'story.runs', { workId })
			const saved = await callCreator(page, 'story.load', {
				workId,
				runId: runs[0].runId,
			})
			expect(saved.state).toMatchObject({
				beats: expect.arrayContaining([
					expect.objectContaining({
						text: '今晚按约赴会。',
						audience: ['me', actor.characterId],
						private: true,
					}),
				]),
			})
			await page.reload()
			await page.getByTestId('story-resume').click()
			await expect(line).toContainText('门边有人点亮一盏灯。')
			const resume = page.getByRole('button', { name: /接着写/ })
			await expect(resume).toContainText('今晚按约赴会。')
			await expect(resume).toContainText('私下告诉')
			await shot('story-resume-prefix', resume)
			phase = 'resume'
			await resume.click()
			await expect(line).toContainText('我看见一张写着时辰的纸条。')
			await listen()
			expect(turns[2]).toContain('门边有人点亮一盏灯。')
			expect(turns[2]).not.toContain('船已经驶离码头。')
			await review.click()
			await expect(
				panel.getByText('今晚按约赴会。', { exact: true }),
			).toHaveCount(1)
			await expect(
				panel.getByText('门边有人点亮一盏灯。', { exact: true }),
			).toHaveCount(1)
			await panel.getByText('现状', { exact: true }).click()
			await expect(panel).toContainText('约定纸条')
			await expect(panel).not.toContainText('未读的船票')
			await panel.getByText('回看', { exact: true }).click()
			await panel.getByRole('button', { name: '整理成番外' }).click()
			const side = page.getByTestId('story-side')
			await side.getByRole('button', { name: /我们约个时间吧/ }).click()
			await side.getByRole('button', { name: /今晚按约赴会/ }).click()
			await side.getByRole('button', { name: '预览', exact: true }).click()
			const who = side.getByRole('checkbox', { name: '旅人', exact: true })
			const whisper = side.getByRole('checkbox', { name: /今晚按约赴会/ })
			await expect(whisper).not.toBeChecked()
			await who.uncheck()
			await who.check()
			await expect(
				side.getByRole('checkbox', { name: /我们约个时间吧/ }),
			).toBeChecked()
			await expect(whisper).not.toBeChecked()
			await shot('story-private-excerpt', side)
			await side.getByRole('button', { name: '重选' }).click()
			await side.getByRole('button', { name: '取消' }).click()
			await panel.getByRole('button', { name: /约在几点/ }).click()
			await expect(line).toContainText('我看见一张写着时辰的纸条。')
			await panel.getByRole('button', { name: '从这句之后另走' }).click()
			phase = 'branch'
			// 最初的邀约发生在对方登场前。回退后当面提名，仍不等于认出对方。
			const refusal = `今晚我不去等${actor.name}了。`
			await send(refusal)
			await expect(line).toContainText('等候的人独自离开。')
			await listen()
			expect(turns[3]).toContain(refusal)
			expect(turns[3]).not.toContain('约定纸条')
			await page.getByRole('button', { name: '换个开局' }).click()
			await page.getByTestId('story-resume').click()
			await expect(line).toContainText('等候的人独自离开。')
			await review.click()
			await panel.getByText('现状', { exact: true }).click()
			await expect(panel).toContainText(`${actor.name}是否来过仍无确证。`)
			await panel.getByText('走过的线', { exact: true }).click()
			await shot('story-branches', panel)
			await expect(panel).not.toContainText('今晚按约赴会。')
			await expect(panel).not.toContainText('我们约个时间吧')
			await panel
				.locator('button:not([aria-current])')
				.filter({ hasText: /^路线 / })
				.click()
			await expect(line).toContainText('我看见一张写着时辰的纸条。')
			await review.click()
			await panel.getByText('现状', { exact: true }).click()
			await expect(panel).toContainText('约定纸条')
			expect(turns).toHaveLength(4)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})

test('走进故事：跨章履约，工程与安装包都保留断线前的私语、交接和回退前的走法', async () => {
	await onStudio(test.info(), async (page, { workId, projectDir }, shot) => {
		await publishV8Chapter(page, workId)
		const secret = '暗号是纸鹤七号，我按约来取票。'
		const prefix = '我看见你留下的记号了。'
		const replies = {
			promise:
				'@show P1\nP1：明早在楼下碰头。\n#在 P1\n#事 deal|promise|P1|me,P1|-|-|明早在楼下交票\n#标 按约下楼\n#可以 好|等一等',
			resume: `P1：${prefix}\nP1：船票给你，我先走了。\n@hide P1\n旁白：门关上了。\n#在 无\n#事 done|kept|P1|me,P1|-|deal|准时抵达楼下\n#事 give|transfer|me|me,P1|P1|-|船票\n#心 P1|1|同伴|相信我会守约\n#标 去港口乘船\n#完 密约如期兑现`,
			opening: '@show P1\nP1：下一班船靠岸了。\n#在 P1\n#完 船已靠岸',
			branch:
				'P1：那我先回去了。\n#在 无\n#事 missed|missed|P1|me,P1|-|deal|没能当面交票\n#可以 道歉|回家',
		}
		let phase: keyof typeof replies | 'interrupt' | 'offline' = 'promise'
		let stream = Promise.withResolvers<ServerResponse>()
		const requests: string[] = []
		const server = createServer(async (req, res) => {
			const body = (await buffer(req)).toString()
			if (!body.includes('#可以')) {
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await textSse('无').text())
				return
			}
			if (phase === 'offline') {
				res
					.writeHead(400, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: { message: '信号中断' } }))
				return
			}
			requests.push(body)
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			if (phase === 'interrupt') {
				phase = 'offline'
				const frame = await textSse(
					`P1：${prefix}\n#事 abandoned|transfer|me|me,P1|P1|-|旧船票\n`,
				).text()
				res.write(`${frame.split('\n\n')[0]}\n\n`)
				stream.resolve(res)
				return
			}
			res.end(await textSse(replies[phase]).text())
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('离线模型未启动')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			const line = page.getByTestId('story-line')
			const options = page.getByTestId('story-options')
			const audience = page.getByRole('combobox', { name: '说给谁听' })
			const panel = page.getByTestId('story-panel')
			const review = page.getByRole('button', { name: '回看与现状' })
			const resume = page.getByTestId('story-resume')
			const finish = options.getByRole('button', { name: '在这里结束这条线' })
			const finished = page.getByText('这条线已结束', { exact: true })
			const send = async (text: string) => {
				await page.getByRole('textbox', { name: '说话或行动' }).fill(text)
				await page.getByRole('button', { name: '发送', exact: true }).click()
			}
			const readThrough = async (last: string) => {
				await expect(line).toContainText(last)
				await expect(async () => {
					if (!(await options.isVisible())) await line.click()
					await expect(options).toBeVisible({ timeout: 300 })
				}).toPass()
			}
			const play = async (version?: number) => {
				const target = version === undefined ? { workId } : { workId, version }
				const { roles, chapters } = await callCreator(
					page,
					'story.world',
					target,
				)
				const actor = roles[0].characterId
				const [first, second] = chapters
				const load = async (runId: string) =>
					(await callCreator(page, 'story.load', { ...target, runId }))
						.state as RunState
				const exit = async () => {
					await page.getByRole('button', { name: '换个开局' }).click()
					await expect(resume).toBeVisible()
					return (await callCreator(page, 'story.runs', target)).runs
				}
				phase = 'promise'
				requests.length = 0
				stream = Promise.withResolvers<ServerResponse>()
				await page.getByRole('radio', { name: '自己写一个' }).click()
				await expect(resume).toBeHidden()
				await page.getByTestId('story-scene').first().click()
				await expect(line.locator('p')).toHaveText(/.+/)
				await send('明早在哪儿交票？')
				await readThrough('明早在楼下碰头。')
				await audience.selectOption(actor)
				phase = 'interrupt'
				await send(secret)
				await expect(line).toContainText(prefix)
				;(await stream.promise).destroy()
				await expect(page.getByRole('alert')).toContainText('接着写', {
					timeout: 30000,
				})
				expect(requests[1]).toContain('这是私下对话')
				expect(requests[1]).toContain(secret)
				const [old] = await exit()
				const interrupted = await load(old.runId)
				expect(interrupted.pending).toMatchObject({
					input: secret,
					prefix: [{ text: prefix }],
				})
				expect(interrupted.memo.items).toEqual({})
				await resume.click()
				phase = 'resume'
				await page.getByRole('button', { name: /接着写/ }).click()
				await expect(line).toContainText('船票给你，我先走了。')
				await expect(async () => {
					if (!(await line.textContent())?.includes('门关上了。'))
						await line.click()
					await expect(line).toContainText('门关上了。', { timeout: 300 })
				}).toPass({ timeout: 10000 })
				await readThrough('门关上了。')
				expect(requests[2]).toContain('这是私下对话')
				expect(requests[2]).toContain(prefix)
				await expect(audience).toBeDisabled()
				await exit()
				const handover = await load(old.runId)
				expect(handover.memo).toMatchObject({
					present: [],
					goal: '去港口乘船',
					people: { [actor]: { score: 1, relation: '同伴' } },
				})
				expect(handover.memo.items).toEqual({ 船票: '' })
				expect(
					handover.events?.filter((e) => !e.id.startsWith('@')),
				).toMatchObject([
					{ id: 'deal', kind: 'promise', actor, chapterId: first.chapterId },
					{
						id: 'done',
						kind: 'kept',
						actor,
						replaces: 'deal',
						chapterId: first.chapterId,
					},
					{
						id: 'give',
						kind: 'transfer',
						actor: 'me',
						source: actor,
						text: '船票',
						chapterId: first.chapterId,
					},
				])
				await resume.click()
				phase = 'opening'
				await expect(options).toBeVisible()
				await expect(finish).toBeHidden()
				await options.getByRole('button', { name: /进入下一章/ }).click()
				await readThrough('下一班船靠岸了。')
				expect(requests[3]).toContain('翻到下一章')
				for (const hidden of ['这是私下对话', secret, prefix, '密约如期兑现'])
					expect(requests[3]).not.toContain(hidden)
				await expect(audience).toBeEnabled()
				await expect(audience).toHaveValue('')
				await expect(
					options.getByRole('button', { name: '先看看，让事情继续' }),
				).toBeEnabled()
				await expect(finish).toBeEnabled()
				if (version === undefined) await shot('story-finish-choice', options)
				await finish.click()
				await expect(finished).toBeVisible()
				await expect(
					page.getByRole('textbox', { name: '说话或行动' }),
				).toBeHidden()
				await expect(
					page.getByRole('button', { name: '先看看，让事情继续' }),
				).toBeHidden()
				await exit()
				await expect(resume).toContainText('这条线已结束')
				await expect(resume).not.toContainText(secret)
				const opened = await load(old.runId)
				expect(opened.routeFinished).toBe(true)
				expect(opened.chapterId).toBe(second.chapterId)
				expect(opened.memo.items).toEqual({ 船票: '' })
				expect(opened.memo.goal).toBe('去港口乘船')
				expect(opened.events?.filter((e) => e.kind === 'chapter')).toHaveLength(
					1,
				)
				expect(
					opened.events?.filter((e) => !e.id.startsWith('@')).map((e) => e.id),
				).toEqual(['deal', 'done', 'give'])
				for (const text of [secret, prefix])
					expect(opened.beats.filter((b) => b.text === text)).toHaveLength(1)
				expect(opened.beats.at(-1)?.private).not.toBe(true)
				await resume.click()
				await expect(line).toContainText('下一班船靠岸了。')
				await expect(finished).toBeVisible()
				if (version === undefined)
					await shot('story-finished-reopened', finished)
				expect(requests).toHaveLength(4)
				await page.getByRole('button', { name: '回看，另走一条线' }).click()
				await panel.getByText('现状', { exact: true }).click()
				await expect(panel).toContainText('船票')
				await expect(panel).toContainText('船已靠岸')
				await expect(panel).toContainText('还没听说结果')
				for (const hidden of [secret, prefix, '准时抵达楼下', '密约如期兑现'])
					await expect(panel).not.toContainText(hidden)
				await shot(
					version === undefined
						? 'story-chapter-project'
						: 'story-chapter-installed',
					panel,
				)
				await panel.getByRole('button', { name: /明早在楼下交票/ }).click()
				await expect(
					panel.getByRole('button', { name: /明早在楼下碰头/ }),
				).toHaveAttribute('aria-expanded', 'true')
				await expect(finished).toBeVisible()
				if (version === undefined) await shot('story-rewind-choice', panel)
				await panel.getByRole('button', { name: '从这句之后另走' }).click()
				await expect(line).toContainText('明早在楼下碰头。')
				phase = 'branch'
				await send('今天来不及赴约了。')
				await readThrough('那我先回去了。')
				expect(requests[4]).not.toContain(secret)
				const runs = await exit()
				expect(runs).toHaveLength(2)
				const branch = await load(runs[0].runId)
				expect(branch.routeFinished).toBeUndefined()
				expect(branch.chapterId).toBe(first.chapterId)
				expect(branch.memo.items).toEqual({})
				expect(branch.memo.people[actor]).toBeUndefined()
				expect(
					branch.events?.filter((e) => !e.id.startsWith('@')).map((e) => e.id),
				).toEqual(['deal', 'missed'])
				expect(await load(old.runId)).toEqual(opened)
				await resume.click()
				await expect(line).toContainText('那我先回去了。')
				await review.click()
				await panel.getByText('现状', { exact: true }).click()
				await expect(panel).toContainText('未履约')
				await expect(panel).toContainText('没能当面交票')
				await expect(panel).not.toContainText('船已靠岸')
				await expect(panel).not.toContainText('还没听说结果')
				await panel.getByText('走过的线', { exact: true }).click()
				const activeRoute = panel.locator('button[aria-current="true"]')
				await expect(activeRoute).toContainText('今天来不及赴约')
				const parentLabel = (await activeRoute.textContent())?.split(' · ')[0]
				if (!parentLabel) throw new Error('未显示当前路线')
				await panel.getByText('现状', { exact: true }).click()
				await panel.getByRole('button', { name: /今天来不及赴约/ }).click()
				await panel.getByRole('button', { name: '另走一条，换一句说' }).click()
				await expect(line).toContainText('明早在楼下碰头。')
				const [grandchild] = await exit()
				expect(grandchild.from?.runId).toBe(runs[0].runId)
				await resume.click()
				await expect(line).toContainText('明早在楼下碰头。')
				await review.click()
				await panel.getByText('现状', { exact: true }).click()
				await expect(panel).toContainText('还没听说结果')
				await expect(panel).not.toContainText('没能当面交票')
				await panel.getByText('走过的线', { exact: true }).click()
				await expect(activeRoute).toContainText(`从${parentLabel} 分出`)
				await expect(panel).not.toContainText('今天来不及赴约了。')
				if (version === undefined) await shot('story-branch-tree', panel)
				expect(await load(runs[0].runId)).toEqual(branch)
				await expect(panel).not.toContainText(secret)
				const savedGrandchild = await load(grandchild.runId)
				// 连续两条非当前路线：焦点不能穿过确认框，转到下一条的删除按钮。
				const firstDrop = panel
					.getByRole('button', { name: '删除这条线' })
					.first()
				await firstDrop.focus()
				await page.keyboard.press('Enter')
				const firstDialog = page.getByRole('dialog', { name: /^删除路线 / })
				await expect(
					firstDialog.getByRole('button', { name: '取消' }),
				).toBeFocused()
				const prompt = await firstDialog.getByRole('heading').textContent()
				await page.keyboard.press('Tab')
				await page.keyboard.press('Tab')
				await expect(
					firstDialog.getByRole('button', { name: '关闭' }),
				).toBeFocused()
				await expect(firstDialog.getByRole('heading')).toHaveText(prompt ?? '')
				await page.keyboard.press('Enter')
				await expect(firstDialog).toBeHidden()
				await expect(firstDrop).toBeFocused()
				expect(await load(old.runId)).toEqual(opened)
				const parentRow = panel.getByRole('listitem').filter({
					has: page.getByText(parentLabel, { exact: true }),
				})
				const drop = parentRow.getByRole('button', { name: '删除这条线' })
				const confirm = page.getByRole('dialog', {
					name: `删除${parentLabel}？`,
				})
				await parentRow.hover()
				await drop.click()
				await expect(confirm).toContainText('删除后无法恢复。其他路线会保留。')
				await confirm.getByRole('button', { name: '取消' }).click()
				await expect(confirm).toBeHidden()
				expect(await load(runs[0].runId)).toEqual(branch)
				await parentRow.hover()
				await drop.click()
				await confirm.getByRole('button', { name: '删除这条线' }).click()
				await expect(confirm).toBeHidden()
				await expect(parentRow).toHaveCount(0)
				await expect(activeRoute).toContainText('原路线已删除')
				expect(
					(await callCreator(page, 'story.runs', target)).runs.map(
						(run) => run.runId,
					),
				).toEqual([grandchild.runId, old.runId])
				expect(await load(grandchild.runId)).toEqual(savedGrandchild)
				expect(await load(old.runId)).toEqual(opened)
				await panel.getByRole('button', { name: /这条线已结束/ }).click()
				await expect(line).toContainText('下一班船靠岸了。')
				await expect(finished).toBeVisible()
				expect(requests).toHaveLength(5)
				await review.click()
				await panel.getByText('回看', { exact: true }).click()
				await panel.getByRole('button', { name: /船票给你，我先走了/ }).click()
				await panel.getByRole('button', { name: '从这句之后另走' }).click()
				await expect(line).toContainText('船票给你，我先走了。')
				const [atExchange] = await exit()
				expect(atExchange.last).toBe('明早在哪儿交票？')
				await expect(resume).toContainText(atExchange.last)
				await expect(resume).not.toContainText(secret)
				await expect(resume).not.toContainText('船票给你，我先走了。')
				const exchanged = await load(atExchange.runId)
				expect(exchanged.beats.find((b) => b.text === secret)?.private).toBe(
					true,
				)
				expect(exchanged.beats.at(-1)?.private).toBe(true)
				expect(exchanged.beats.at(-1)?.text).toBe('船票给你，我先走了。')
				expect(exchanged.memo).toMatchObject({
					items: { 船票: '' },
					present: [actor],
					people: { [actor]: { relation: '同伴', score: 1 } },
				})
				expect(
					exchanged.events
						?.filter((e) => !e.id.startsWith('@'))
						.map((e) => e.id),
				).toEqual(['deal', 'done', 'give'])
				await resume.click()
				await expect(line).toContainText('船票给你，我先走了。')
				await review.click()
				await panel.getByText('走过的线', { exact: true }).click()
				await expect(panel).toContainText(atExchange.last)
				await expect(panel).not.toContainText(secret)
				await expect(panel).not.toContainText('船票给你，我先走了。')
				await page.keyboard.press('Escape')
				await exit()
				expect(requests).toHaveLength(5)
				expect(await load(atExchange.runId)).toEqual(exchanged)
				expect(await load(old.runId)).toEqual(opened)
			}
			await page
				.getByTestId('shell-current-work')
				.getByRole('link', { name: /作品页/ })
				.click()
			await page.getByRole('button', { name: '进入故事' }).click()
			await play()
			const { volumeId } = await callCreator(page, 'workflow.get', { workId })
			const { book } = await installV8Work(
				page,
				projectDir,
				workId,
				volumeId,
				join(dirname(projectDir), 'cross-chapter.novelive'),
			)
			await page.goto(page.url().replace(/#.*/, '#/'))
			await page.getByRole('tab', { name: '导入的作品', exact: true }).click()
			await page
				.getByTestId('library-book')
				.filter({ hasText: book.title })
				.getByRole('button', { name: '进入故事' })
				.click()
			await play(book.version)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})

test('走进故事：自己写的人开场，说话后故事接着走，回头另走一条，退出后能接上；导入的作品包也能走进去', async () => {
	await onStudio(test.info(), async (page, { workId, projectDir }) => {
		await publishV8Chapter(page, workId)
		const { bible } = await callCreator(page, 'bibleAssets.list', { workId })
		const alice = bible.character[0].name
		const turns: string[] = []
		const corrections: string[] = []
		const textRequests: string[] = []
		const replies = [
			`${alice}：「你是谁？」\n#时地 夜 · 码头\n#记 ${alice}见到了我\n#可以 我叫小林|（后退一步）|你又是谁`,
			`${alice}：「小林，跟我来。」\n#得 提灯：她递给我的\n#可以 好|不去|（点头）`,
			`@bg none\n${alice}：「那就算了。」\n守塔人：「站住。」\n#时地 夜 · 灯塔下\n#可以 等等|再见|（转身）`,
			`${alice}：「又是陌生人。」\n#可以 嗯|不是|（沉默）`,
		]
		const server = createServer(async (req, res) => {
			const body = (await buffer(req)).toString()
			if (req.url?.includes('/chat/completions'))
				textRequests.push(String(req.headers['idempotency-key']))
			if (req.url?.includes('/images/')) {
				const figure = `<svg width="320" height="480"><rect x="90" y="60" width="140" height="420" fill="#753"/></svg>`
				const image = body.includes('transparent background')
					? await sharp(Buffer.from(figure)).png().toBuffer()
					: await sharp({
							create: {
								width: 320,
								height: 180,
								channels: 3,
								background: '#357',
							},
						})
							.png()
							.toBuffer()
				res
					.writeHead(200, { 'content-type': 'application/json' })
					.end(
						JSON.stringify({ data: [{ b64_json: image.toString('base64') }] }),
					)
				return
			}
			if (body.includes('只重写这一句')) {
				corrections.push(body)
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await textSse('对方注意到了我。').text())
				return
			}
			const turn = body.includes('#可以')
			if (turn) turns.push(body)
			const text = turn
				? replies.shift()
				: body.includes('主体：')
					? '主体：两个人在码头'
					: '无'
			res
				.writeHead(text ? 200 : 500, { 'content-type': 'text/event-stream' })
				.end(text && (await textSse(text).text()))
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('离线模型未启动')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await page
				.getByTestId('shell-current-work')
				.getByRole('link', { name: /作品页/ })
				.click()
			await page.getByRole('button', { name: '进入故事' }).click()
			await page.getByRole('radio', { name: '自己写一个' }).click()
			await page.getByRole('textbox', { name: '名字' }).fill('小林')
			await page.getByTestId('story-scene').first().click()

			const line = page.getByTestId('story-line')
			const options = page.getByTestId('story-options')
			const input = page.getByRole('textbox', { name: '说话或行动' })
			// 一直往下点，直到轮到我。
			const listen = () =>
				expect(async () => {
					if (!(await options.isVisible())) await line.click()
					await expect(options).toBeVisible({ timeout: 300 })
				}).toPass()
			await listen()
			// 原作播完了，也总有一个能点的去处。
			await options.getByRole('button', { name: '先看看，让事情继续' }).click()
			await expect(line).toContainText('你是谁？')
			await listen()
			expect(corrections).toHaveLength(1)
			expect(corrections[0]).toContain(`${alice}见到了我`)
			expect(corrections[0]).not.toContain('你是谁？')
			// 画下来的这一幕留在回看里，往下走就收起。
			await page.getByRole('button', { name: '画下这一幕' }).click()
			await expect(page.getByText('正在画这一幕…')).toBeHidden()
			await options.getByRole('button', { name: '我叫小林' }).click()
			await expect(line).toContainText('小林，跟我来。')
			await listen()
			expect(turns[1]).toContain('我叫小林')

			await page.getByRole('button', { name: '回看与现状' }).click()
			const panel = page.getByTestId('story-panel')
			await expect(panel.getByRole('img')).toHaveCount(1)
			await panel.getByText('现状', { exact: true }).click()
			await expect(panel).toContainText('提灯')
			await panel.getByText('回看', { exact: true }).click()
			await panel.getByRole('button', { name: /你是谁？/ }).click()
			await panel.getByRole('button', { name: '从这句之后另走' }).click()
			await expect(line).toContainText('你是谁？')
			await listen()
			await input.fill('（转身就走）')
			await input.press('Enter')
			await expect(line).toContainText('那就算了。')
			await listen()
			// 走到没有背景图的地方，可以当场画出来。
			await page.getByRole('button', { name: '画出这个地方' }).click()
			await expect(page.getByText('正在画这个地方…')).toBeHidden()
			await expect(
				page.getByRole('button', { name: '画下这一幕' }),
			).toBeEnabled()
			// 没有立绘的人开口，也可以当场画出来，画好就上台。
			await page.getByRole('button', { name: '画出守塔人' }).click()
			await expect(page.getByText('正在画守塔人…')).toBeHidden()
			await expect(
				page.getByRole('button', { name: '画出守塔人' }),
			).toHaveCount(0)
			await expect(page.getByRole('alert')).toHaveCount(0)
			// 另走一条时，被退掉的那段不能再影响后面。
			expect(turns[2]).not.toContain('跟我来')
			expect(turns[2]).not.toContain('提灯：')

			await page.getByRole('button', { name: '换个开局' }).click()
			await page.getByTestId('story-resume').click()
			await expect(line).toContainText('站住。')
			await expect(
				page.getByRole('button', { name: '画出守塔人' }),
			).toHaveCount(0)
			const { runs } = await callCreator(page, 'story.runs', { workId })
			expect(runs).toHaveLength(2)
			expect(turns).toHaveLength(3)
			const storyRequests = (
				await callCreator(page, 'usage.list', { workId })
			).records
				.map((r) => r.usage)
				.filter((r) => r.origin === 'story')
			expect(storyRequests.filter((r) => r.kind === 'image')).toHaveLength(3)
			expect(
				storyRequests
					.filter((r) => r.kind === 'text')
					.map((r) => r.requestKey)
					.sort(),
			).toEqual(textRequests.toSorted())

			const { volumeId } = await callCreator(page, 'workflow.get', { workId })
			const { book } = await installV8Work(
				page,
				projectDir,
				workId,
				volumeId,
				join(dirname(projectDir), 'story.novelive'),
			)
			await page.goto(page.url().replace(/#.*/, '#/'))
			await page.getByRole('tab', { name: '导入的作品', exact: true }).click()
			await page
				.getByTestId('library-book')
				.filter({ hasText: book.title })
				.getByRole('button', { name: '进入故事' })
				.click()
			// 工程里的走法不会混进作品包。
			await expect(page.getByTestId('story-resume')).toBeHidden()
			await page.getByRole('radio', { name: '自己写一个' }).click()
			await page.getByTestId('story-scene').first().click()
			await listen()
			await input.fill('（走过去）')
			await input.press('Enter')
			await expect(line).toContainText('又是陌生人。')
			await listen()
			await page.getByRole('button', { name: '换个开局' }).click()
			await expect(page.getByTestId('story-resume')).toBeVisible()
			expect(
				(
					await callCreator(page, 'story.runs', {
						workId,
						version: book.version,
					})
				).runs,
			).toHaveLength(1)
			const all = (await callCreator(page, 'usage.list', { workId })).records
			expect(
				all
					.filter((r) => r.usage.origin === 'story' && r.usage.kind === 'text')
					.map((r) => r.id)
					.sort(),
			).toEqual(textRequests.toSorted())
		} finally {
			server.close()
		}
	})
})
