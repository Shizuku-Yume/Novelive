import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { callCreator, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

// Only the model endpoint is local. A held turn lets the editor mutate the
// same working draft while the real proposal request is in flight.
async function director() {
	const held = Promise.withResolvers<void>()
	const revise = Promise.withResolvers<void>()
	const cancellation = Promise.withResolvers<void>()
	const requests: string[] = []
	const unexpected: string[] = []
	const server = createServer(async (req, res) => {
		const body = (await buffer(req)).toString()
		if (
			!req.url?.endsWith('/chat/completions') ||
			!body.includes('选段演出导演')
		) {
			unexpected.push(req.url ?? '')
			res.writeHead(400).end()
			return
		}
		requests.push(body)
		if (requests.length === 1) await held.promise
		if (requests.length === 2) await revise.promise
		if (requests.length === 3) await cancellation.promise
		if (res.destroyed) return
		const content = JSON.stringify({
			reason: '雨声之后再把注意力交给说话人。',
			needArt: [],
			groups: body.includes('保留末句')
				? [
						{
							reason: '只调整开头的节奏。',
							ops: [{ op: 'pause', atLineId: '0001', duration: 0.5 }],
						},
					]
				: [
						{
							reason: '用短促的震动提示窗外有动静。',
							ops: [
								{
									op: 'impact',
									atLineId: '0001',
									strength: 0.25,
									duration: 0.2,
								},
							],
						},
						{
							reason: '等她开口后再拉近。',
							ops: [
								{
									op: 'focus',
									target: 'alice',
									atLineId: '0002',
									scale: 1.2,
									pace: 'slow',
								},
							],
						},
					],
		})
		res.writeHead(200, {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
		})
		for (const done of [false, true]) {
			const chunk = {
				id: 'chatcmpl-direction',
				object: 'chat.completion.chunk',
				choices: [
					{
						index: 0,
						delta: done ? {} : { role: 'assistant', content },
						finish_reason: done ? 'stop' : null,
					},
				],
				usage: done
					? { prompt_tokens: 24, completion_tokens: 32, total_tokens: 56 }
					: undefined,
			}
			res.write('data: ' + JSON.stringify(chunk) + '\n\n')
		}
		res.end('data: [DONE]\n\n')
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('离线服务未启动')
	return {
		baseUrl: 'http://127.0.0.1:' + address.port,
		requests,
		unexpected,
		release: () => held.resolve(),
		revise: () => revise.resolve(),
		cancelled: () => cancellation.resolve(),
		async close() {
			held.resolve()
			revise.resolve()
			cancellation.resolve()
			await server[Symbol.asyncDispose]()
		},
	}
}

test('W1 / W3：演出工作台在草稿上对照、选组、撤销、应用并拒绝过期提案', async () => {
	test.setTimeout(240000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		page.setDefaultTimeout(16000)
		const fixture = await director()
		try {
			await configureCrew(page, fixture.baseUrl)
			const at = { workId, chapterId: 'ch0001' }
			const chapter = async () =>
				(await callCreator(page, 'editor.snapshot', at)).chapter
			const original = await chapter()
			const revision = async () =>
				(await callCreator(page, 'crew.chapters', { workId })).rows[0].revision
			const key = {
				workId,
				ownerId: at.chapterId,
				kind: 'script' as const,
				baseRevision: await revision(),
			}
			const draft = async () =>
				(await callCreator(page, 'crew.draft.get', key)).draft?.content
					.scenes?.[0].nvs
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const line = (n: number) =>
				page.getByRole('textbox', { name: '第 ' + n + ' 行', exact: true })
			const stage = page.getByTestId('draft-stage')
			const inspector = page.getByTestId('direction-inspector')
			const review = inspector.getByTestId('direction-review')
			const select = (name: string) =>
				inspector.getByRole('combobox', { name, exact: true })
			const adopt = async () => {
				await button('采用到草稿').click()
				await expect(review).toHaveCount(0)
				await expect(page.getByText('已暂存', { exact: true })).toBeVisible()
			}
			const range = async () => {
				await line(1).click()
				await line(2).click({ modifiers: ['Shift'] })
				await expect(inspector).toContainText('第 1–2 行')
			}
			const ask = async () => {
				await range()
				await inspector
					.getByRole('textbox', { name: '给导演的要求' })
					.fill('保留念白，等她开口再拉近。')
				await button('请导演改').click()
			}
			await button('剧本').click()
			await line(2).click()
			await button('预览编辑').click()
			await expect(stage).toContainText('你终于来了')
			await stage.click({ position: { x: 25, y: 55 } })
			await expect(select('舞台对象')).toHaveValue('')
			await stage.click()
			await expect(select('舞台对象')).toHaveValue('alice')
			await expect(stage).toContainText('你终于来了')
			await shot('direction-inspect', inspector)
			await inspector
				.getByRole('button', { name: '调整', exact: true })
				.last()
				.click()
			await select('切换方式').selectOption('fade')
			await button('更多设置').click()
			await inspector
				.getByRole('spinbutton', { name: '时长（秒）' })
				.fill('0.6')
			await button('预览改动').click()
			await button('具体改动').click()
			await expect(review.getByText(/淡入淡出/)).toBeVisible()
			await adopt()
			await expect
				.poll(draft)
				.toContain(
					'@show alice/casual/neutral center transition fade duration 0.6',
				)
			await button('自己调整').click()
			await select('演出动作').selectOption('expression')
			await select('造型与表情').selectOption('alice/casual/smile')
			await button('预览改动').click()
			await adopt()
			const manual = await draft()
			expect(manual).toContain('@face alice/casual/smile')
			// Same reply and artwork, different lead-ins. Only the lead-in is
			// edited between runs; inside each A/B pair the text stays fixed.
			for (const [name, lead, op, order] of [
				['daily', '她放下杯子，替我拉开椅子。', 'pause', ['现在', '改后']],
				['turn', '她把辞别信藏进了袖口。', 'focus', ['改后', '现在']],
				['action', '玻璃突然碎裂，她一把拽住我。', 'impact', ['现在', '改后']],
			] as const) {
				await line(1).fill(lead)
				await expect.poll(draft).toContain(lead)
				await range()
				await button('自己调整').click()
				await select('演出动作').selectOption(op)
				await button('更多设置').click()
				await select('触发行').selectOption('0002')
				await button('预览改动').click()
				await expect(review).toBeVisible()
				for (const version of order) {
					await button(version).click()
					await expect(button(version)).toHaveAttribute('aria-pressed', 'true')
					await expect(stage).toContainText(lead)
					await expect(stage).toContainText('你终于来了。', { timeout: 12000 })
					await expect(stage.locator('.nl-player-text')).toHaveAttribute(
						'data-text-finished',
						'true',
					)
					await page.mouse.move(12, 12)
					await shot(
						'direction-' +
							name +
							(version === '现在' ? '-original' : '-proposal'),
						review,
					)
				}
				await button('返回修改').click()
				await button('撤销').click()
				await expect.poll(draft).toBe(manual)
			}
			expect(fixture.requests).toHaveLength(0)
			await range()
			const issue = (name: string) =>
				inspector.getByRole('checkbox', { name, exact: true })
			await expect(button('请导演改')).toBeDisabled()
			await issue('说话的人不在画面里').check()
			await issue('太平淡').check()
			await issue('太闹').check()
			await expect(issue('太平淡')).not.toBeChecked()
			await expect(issue('说话的人不在画面里')).toBeChecked()
			await expect(button('请导演改')).toBeEnabled()
			await ask()
			await expect.poll(() => fixture.requests.length).toBe(1)
			expect(fixture.requests[0]).toContain('说话的人不在画面里')
			expect(fixture.requests[0]).toContain('太闹')
			expect(fixture.requests[0]).toContain('保留念白，等她开口再拉近。')
			await expect(inspector).toContainText('导演正在看这几句')
			await expect(
				inspector.getByRole('textbox', { name: '给导演的要求' }),
			).not.toBeEditable()
			await line(1).fill('细雨打在玻璃上。')
			fixture.release()
			await expect(inspector).toContainText('草稿已变化')
			await expect(review).toHaveCount(0)
			await expect.poll(draft).toContain('细雨打在玻璃上。')
			const before = await draft()
			await ask()
			await expect.poll(() => fixture.requests.length).toBe(2)
			await line(1).click()
			await inspector
				.getByRole('textbox', { name: '给导演的要求' })
				.fill('只调节奏，保留末句。')
			fixture.revise()
			await button('请导演改').click()
			await expect.poll(() => fixture.requests.length).toBe(3)
			await inspector.getByRole('button', { name: '取消', exact: true }).click()
			fixture.cancelled()
			await expect(
				inspector.getByRole('textbox', { name: '给导演的要求' }),
			).toHaveValue('只调节奏，保留末句。')
			await expect(review).toHaveCount(0)
			expect(await draft()).toBe(before)
			await button('请导演改').click()
			await expect(review.getByRole('checkbox')).toHaveCount(1)
			await button('具体改动').click()
			await expect(review.getByText(/停顿/)).toBeVisible()
			await adopt()
			const narrowed = await draft()
			expect(narrowed).toContain('@wait 0.5')
			expect(narrowed?.slice(narrowed.indexOf('@bg'))).toEqual(
				before?.slice(before.indexOf('@bg')),
			)
			await button('撤销').click()
			await expect.poll(draft).toBe(before)
			await ask()
			await expect(review.getByRole('checkbox')).toHaveCount(2)
			expect(fixture.requests[1]).toContain('细雨打在玻璃上。')
			expect(fixture.requests[1]).toContain('alice/casual/smile')
			await expect(review).toContainText('雨声之后再把注意力交给说话人。')
			await review.getByRole('button', { name: '具体改动' }).first().click()
			await expect(review.getByText(/短促冲击/)).toBeVisible()
			await expect(review).toContainText('等她开口后再拉近。')
			for (const version of ['现在', '改后']) {
				await button(version).click()
				await expect(button(version)).toHaveAttribute('aria-pressed', 'true')
				await expect(stage).toContainText('细雨打在玻璃上。')
				await expect(stage).toContainText('你终于来了', { timeout: 12000 })
				await page.mouse.move(12, 12)
				await shot(
					version === '现在' ? 'direction-original' : 'direction-proposal',
					review,
				)
			}
			await button('和制片讨论').click()
			const compose = page.getByTestId('session-compose')
			await expect(compose).toContainText('等她开口后再拉近。')
			await expect(compose).toContainText('细雨打在玻璃上。')
			if (await page.evaluate(() => !!window.novelive.host.captureStage))
				await expect(
					compose.getByRole('img', { name: '图片附件' }),
				).toBeVisible()
			await shot('direction-discussion', compose)
			await page.keyboard.press('Escape')
			await expect(compose).not.toBeVisible()
			await button('返回修改').click()
			expect(await draft()).toBe(before)
			expect((await chapter()).revision).toBe(original.revision)
			await ask()
			await review
				.getByRole('checkbox', {
					name: '用短促的震动提示窗外有动静。',
					exact: true,
				})
				.click()
			await expect(review.getByRole('checkbox').first()).not.toBeChecked()
			await shot('direction-group', review)
			await adopt()
			const picked = await draft()
			expect(picked).toContain('@zoom 1.2')
			expect(picked).not.toContain('@shake')
			expect(picked).toContain('@face alice/casual/smile')
			await button('撤销').click()
			await expect.poll(draft).toBe(before)
			await ask()
			await review
				.getByRole('checkbox', {
					name: '用短促的震动提示窗外有动静。',
					exact: true,
				})
				.click()
			await expect(review.getByRole('checkbox').first()).not.toBeChecked()
			await adopt()
			await expect.poll(draft).toBe(picked)
			await button('应用修改').click()
			await button('确认应用').click()
			await expect(button('应用修改')).toBeDisabled()
			expect((await chapter()).scenes[0].nvs).toBe(picked)
			await button('预览编辑').click()
			await line(2).click()
			await button('自己调整').click()
			await expect(inspector).toContainText('镜头焦点')
			const progress = () =>
				page.evaluate((id) => window.novelive.host.progress?.load(id), workId)
			const prior = await progress()
			await button('全屏试玩').click()
			await expect(page.locator('.nl-player')).toHaveAttribute(
				'data-sentence-id',
				'0002',
			)
			await shot('direction-playtest')
			await button('去剧本').click()
			await expect(line(2)).toHaveValue('你终于来了。')
			expect((await progress())?.mainline).toEqual(prior?.mainline)
			// A separate revision must not be overwritten by even a manual proposal.
			await line(1).click()
			await line(1).fill('未应用的新稿。')
			await button('自己调整').click()
			await select('演出动作').selectOption('impact')
			await button('预览改动').click()
			await expect(review).toBeVisible()
			const { draft: other } = await callCreator(page, 'crew.draft.put', {
				...key,
				baseRevision: await revision(),
				partId: 'another-editor',
				content: {
					edits: [
						{
							sceneId: original.scenes[0].sceneId,
							edit: {
								kind: 'text',
								lineId: '0001',
								previous: ': 细雨打在玻璃上。',
								next: ': 灯光亮了。',
							},
						},
					],
				},
			})
			const id = { workId, draftId: other.draftId }
			const { impactRef } = await callCreator(page, 'editor.previewImpact', id)
			await callCreator(page, 'editor.applyDraft', { ...id, impactRef })
			await expect(inspector).toContainText('正式稿已变化')
			await expect(button('采用到草稿')).toHaveCount(0)
			await expect(line(1)).toHaveValue('未应用的新稿。')
			expect((await chapter()).scenes[0].nvs).toContain('灯光亮了。')
			expect(fixture.unexpected).toEqual([])
		} finally {
			await fixture.close()
		}
	})
})

test('W3：选段不越界，移动或移除停顿时从同一句回放', async () => {
	test.setTimeout(180000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const at = { workId, chapterId: 'ch0001' }
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const scene = chapter.scenes[0]
		const lead = '她推开走廊尽头的木门，听见楼下有人喊她的名字。'
		const middle = '隔着雨帘，她抬起了头。'
		const nvs = [
			scene.nvs,
			': ' + lead + ' #a001',
			'@wait 0.3 #a002',
			': ' + middle + ' #a003',
			': 还有一步。 cont #a004',
			': 她停在门前。 #a005',
			'@caption 片刻之后 #a006',
			': 门终于开了。 #a007',
		].join('\n')
		const key = {
			workId,
			ownerId: at.chapterId,
			kind: 'script' as const,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
		}
		await callCreator(page, 'crew.draft.put', {
			...key,
			content: {
				scenes: [{ sceneId: scene.sceneId, sourceIds: scene.sourceIds, nvs }],
			},
		})
		const current = async () =>
			(await callCreator(page, 'crew.draft.get', key)).draft?.content
				.scenes?.[0].nvs
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const inspector = page.getByTestId('direction-inspector')
		const select = (name: string) =>
			inspector.getByRole('combobox', { name, exact: true })
		const line = (n: number) =>
			page.getByRole('textbox', { name: '第 ' + n + ' 行', exact: true })
		const stage = page.getByTestId('draft-stage')
		const text = stage.locator('.nl-player-text')
		const row = page.getByTestId('script-line')
		await button('剧本').click()
		await button('预览编辑').click()
		await button('选择第 3 行').click()
		await button('选择第 5 行').click()
		await expect(button('调整选段演出')).toBeDisabled()
		await button('选择第 4 行').click()
		await button('调整选段演出').click()
		await expect(inspector).toContainText('第 3–5 行')
		await expect(text).toContainText(lead)
		await page.mouse.move(12, 12)
		await shot('direction-long-selection', inspector)
		for (const move of [false, true]) {
			await line(4).click()
			if (move) await line(7).click({ modifiers: ['Shift'] })
			await expect(inspector).toContainText(move ? '第 4–7 行' : '第 4 行')
			await button('自己调整').click()
			if (move) {
				await inspector
					.getByRole('button', { name: '调整', exact: true })
					.click()
				await button('更多设置').click()
				await select('触发行').selectOption('a005')
				await button('预览改动').click()
			} else
				await inspector
					.getByRole('button', { name: '移除', exact: true })
					.click()
			await expect(page.getByTestId('direction-review')).toBeVisible()
			for (const version of ['现在', '改后']) {
				const previous = await text.elementHandle()
				await button(version).click()
				await expect
					.poll(() => previous.evaluate((el) => el.isConnected))
					.toBe(false)
				// The first actual rendered sentence must be the same on both sides.
				expect(await text.textContent()).toContain(middle)
				await expect(row.nth(4)).toHaveAttribute('data-playing', 'true')
			}
			await expect(row.nth(3)).toBeInViewport({ ratio: 0.99 })
			await button('采用到草稿').click()
			await expect(inspector).toContainText(move ? '第 4–7 行' : '第 4 行')
			await expect(inspector).toContainText(middle)
			await expect(row.nth(3)).toHaveAttribute('data-direction', 'true')
			await expect(row.nth(move ? 7 : 4)).not.toHaveAttribute(
				'data-direction',
				'true',
			)
			await expect(text).toContainText(middle)
			if (move)
				await expect
					.poll(current)
					.toContain('@wait 0.3 #a002\n: 她停在门前。 #a005')
			else await expect.poll(current).not.toContain('#a002')
			await button('撤销').click()
			await expect.poll(current).toBe(nvs)
		}
		// The extra reaction immediately following the selection is the endpoint.
		// Both cont and an unqualified caption normally advance without a click.
		for (const [start, expected, at] of [
			[5, '还有一步。', 5],
			[7, '片刻之后', 7],
		] as const) {
			await line(start).click()
			await button('重播').click()
			await expect(text).toContainText(expected, { timeout: 12000 })
			await expect(text).toHaveAttribute('data-text-finished', 'true')
			await stage.dblclick()
			await expect(text).toContainText(expected)
			await expect(row.nth(at)).toHaveAttribute('data-playing', 'true')
			await expect(button('停止播放')).toBeVisible()
			await button('停止播放').click()
		}
	})
})
