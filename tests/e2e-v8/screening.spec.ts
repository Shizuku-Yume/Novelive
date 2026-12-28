import { once } from 'node:events'
import { createServer } from 'node:http'
import { text } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { withArchivist } from './support/archivist'
import { picture } from './support/pictures'
import { callCreator, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

// Compare pixels, not file bytes: the vision transport can re-encode large frames.
const pixels = (url: string) =>
	sharp(Buffer.from(url.split(',')[1], 'base64'))
		.resize(64, 36)
		.removeAlpha()
		.raw()
		.toBuffer()
function difference(a: Buffer, b: Buffer) {
	let sum = 0
	for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i])
	return sum / a.length
}

test('W7：按原位置逐处请导演改，采用后复查，下一处使用最新草稿', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const at = { workId, chapterId: 'ch0001' }
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const owner = {
			workId,
			kind: 'script' as const,
			ownerId: at.chapterId,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
		}
		const nvs = `scene 门口
source p0001-p0001

@bg corridor/day none
alice: 楼下有人。 #0001
: 他推开了窗。 #0002
alice: 还在吗？ #0003
alice: 听得见吗？ #0004
`
		await callCreator(page, 'crew.draft.put', {
			...owner,
			content: {
				scenes: [
					{ sceneId: chapter.scenes[0].sceneId, sourceIds: ['p0001'], nvs },
				],
			},
		})
		const saved = async () =>
			(await callCreator(page, 'crew.draft.get', owner)).draft?.content
				.scenes?.[0].nvs
		const requests: string[] = []
		const server = createServer(async (req, res) => {
			const body = await text(req)
			if (
				!req.url?.endsWith('/chat/completions') ||
				!body.includes('选段演出导演')
			) {
				res.writeHead(400).end()
				return
			}
			requests.push(body)
			const first = requests.length === 1
			const content = JSON.stringify({
				reason: '让画外音稍晚响起。',
				needArt: [],
				groups: [
					{
						reason: first ? '听见楼下的声音。' : '等窗户打开。',
						ops: [
							{
								op: 'pause',
								atLineId: first ? '0001' : '0003',
								duration: first ? 0.45 : 0.65,
							},
						],
					},
				],
			})
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			for (const done of [false, true]) {
				const chunk = {
					id: 'chatcmpl-screening',
					object: 'chat.completion.chunk',
					choices: [
						{
							index: 0,
							delta: done ? {} : { role: 'assistant', content },
							finish_reason: done ? 'stop' : null,
						},
					],
				}
				res.write(`data: ${JSON.stringify(chunk)}\n\n`)
			}
			res.end('data: [DONE]\n\n')
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('Missing director endpoint')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await page
				.getByTestId('chapter-board')
				.getByRole('button', { name: /旧校舍走廊/ })
				.click()
			await page
				.getByTestId('chapter-chain')
				.getByRole('button', { name: '成片检查' })
				.click()
			const panel = page.getByTestId('screening')
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const boxes = panel.getByRole('checkbox', { name: /说话人不在场/ })
			await expect(boxes).toHaveCount(2)
			await boxes.last().press('Space')
			await boxes.first().press('Space')
			await button('请导演改 · 2 处').press('Enter')
			await expect(button('采用到草稿')).toBeEnabled()
			expect(requests).toHaveLength(1)
			expect(requests[0]).toContain('第 1 行')
			expect(requests[0]).toContain('说话人不在场')
			expect(await saved()).toBe(nvs)
			await button('现在').click()
			await button('改后').click()
			await button('采用到草稿').click()
			await expect(panel).toContainText('第 1 / 2 处')
			await expect(panel).toContainText('这处还没改好')
			await expect.poll(saved).toContain('@wait 0.45')
			expect(requests).toHaveLength(1)
			await shot('screening-queue-recheck', panel)
			const marker = panel.getByText('已放进草稿。', { exact: false })
			await expect(marker).toBeVisible()
			const dialogue = page
				.getByTestId('script-line')
				.nth(3)
				.locator('textarea[data-script-body]')
			await expect(dialogue).toHaveValue('还在吗？')
			await dialogue.press('ControlOrMeta+d')
			await button('下一处').click()
			await expect(panel).toContainText('问题范围已变化，请返回列表查看。')
			expect(requests).toHaveLength(1)
			await button('撤销').click()
			await expect(panel).toContainText('第 4–5 行')
			await button('上一处').click()
			await expect(marker).toBeVisible()
			await button('下一处').click()
			await expect(button('采用到草稿')).toBeEnabled()
			expect(requests).toHaveLength(2)
			expect(requests[1]).toContain('第 4–5 行')
			await expect(page.getByTestId('script-line').nth(3)).toBeInViewport({
				ratio: 0.99,
			})
			expect(await saved()).not.toContain('@wait 0.65')
			await button('改后').click()
			await button('采用到草稿').click()
			await expect(panel).toContainText('第 2 / 2 处')
			await expect.poll(saved).toContain('@wait 0.65')
			expect(await saved()).toContain('@wait 0.45')
			await expect(marker).toBeVisible()
			await button('撤销').click()
			await expect.poll(saved).not.toContain('@wait 0.65')
			await expect(panel).toContainText('第 2 / 2 处')
			await expect(panel).toContainText('第 4–5 行')
			await expect(marker).toHaveCount(0)
			await button('上一处').click()
			await expect(panel).toContainText('第 1 / 2 处')
			await expect(marker).toBeVisible()
			await button('下一处').click()
			await expect(panel).toContainText('第 2 / 2 处')
			await expect(marker).toHaveCount(0)
			expect(requests).toHaveLength(2)
		} finally {
			server.closeAllConnections()
			await server[Symbol.asyncDispose]()
		}
	})
})

test('W2：成片检查对照双人站位，保留原演出或明确采用到草稿', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const at = { workId, chapterId: 'ch0001' }
		const { items } = await callCreator(page, 'bibleAssets.sourcePage', {
			workId,
		})
		await withArchivist(
			page,
			workId,
			items[0].anchor.importId,
			async (write) => {
				await write('character', {
					id: 'shen',
					name: '沈默',
					aliases: [],
					firstSeenChapter: at.chapterId,
					status: 'confirmed',
				})
			},
		)
		await callCreator(page, 'config.update', {
			providers: [],
			assignments: {
				fast: null,
				main: null,
				writing: null,
				visual: null,
				image: null,
			},
		})
		const left = 'shen/coat/neutral',
			right = 'alice/casual/neutral'
		await callCreator(page, 'bibleAssets.replaceUpload', {
			workId,
			assetId: left,
			anchorId: 'shen',
			targetRevision: 0,
			kind: 'character',
			dataBase64: (await picture('shenmo-standing')).toString('base64'),
		})
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const nvs = `scene 门口
source p0001-p0001

@bg corridor/day none
@show ${left} left
@show ${right} right
shen: 你带钥匙了吗？ #0001
alice: 在我这里。 #0002
`
		const revision = async () =>
			(await callCreator(page, 'crew.chapters', { workId })).rows[0].revision
		const owner = { workId, kind: 'script' as const, ownerId: at.chapterId }
		const { draft } = await callCreator(page, 'crew.draft.put', {
			...owner,
			baseRevision: await revision(),
			content: {
				scenes: [
					{ sceneId: chapter.scenes[0].sceneId, sourceIds: ['p0001'], nvs },
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		// Register the existing drawings after publication, as for an old work.
		const { volumeId } = await callCreator(page, 'bibleAssets.list', { workId })
		for (const [assetId, direction] of [
			[left, 'left'],
			[right, 'right'],
		] as const) {
			const { asset } = await callCreator(page, 'bibleAssets.get', {
				workId,
				assetId,
			})
			if (!asset?.currentContent) throw new Error('Missing portrait')
			await callCreator(page, 'bibleAssets.setCostumeFacing', {
				workId,
				volumeId,
				facing: {
					assetId,
					direction,
					contentId: asset.currentContent.contentId,
				},
			})
		}
		const before = await callCreator(page, 'production.playerChapter', at)
		const draftKey = { ...owner, baseRevision: await revision() }
		const saved = async () =>
			(await callCreator(page, 'crew.draft.get', draftKey)).draft?.content
				.scenes?.[0].nvs
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /旧校舍走廊/ })
			.click()
		await page
			.getByTestId('chapter-chain')
			.getByRole('button', { name: '成片检查' })
			.click()
		const panel = page.getByTestId('screening')
		const clue = panel.getByTestId('screening-gaze')
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		await clue.click()
		await expect(page.getByTestId('draft-stage')).toContainText(
			'你带钥匙了吗？',
		)
		await expect(button('采用到草稿')).toBeDisabled()
		await shot('screening-gaze-original', panel)
		const capture = async () => {
			await button('在舞台取帧').click()
			const frame = panel.getByTestId('frame-after').locator('img')
			await expect(frame).toBeVisible({ timeout: 20000 })
			return pixels(
				await frame.evaluate((image: HTMLImageElement) => image.src),
			)
		}
		await expect(button('在舞台取帧')).not.toBeVisible()
		await button('请美术监修看画面').click()
		const original = await capture()
		await button('互换站位').click()
		await expect(button('互换站位')).toHaveAttribute('aria-pressed', 'true')
		await expect(button('应用修改')).toBeDisabled()
		await shot('screening-gaze-swap', panel)
		expect(difference(original, await capture())).toBeGreaterThan(1)
		await button('现在').click()
		await expect(button('采用到草稿')).toBeDisabled()
		await button('互换站位').click()
		await button('没问题，下一处').click()
		if (await button('全部线索').isVisible()) await button('全部线索').click()
		await button('重新检查').click()
		await expect(button('恢复已保留的线索')).toBeVisible()
		await expect(clue).toHaveCount(0)
		expect(await saved()).toBeUndefined()
		await button('恢复已保留的线索').click()
		await clue.click()
		await button('互换站位').click()
		await button('采用到草稿').click()
		await expect
			.poll(saved)
			.toBe(
				nvs
					.replace(`${left} left`, `${left} right`)
					.replace(`${right} right`, `${right} left`),
			)
		await expect(panel).toContainText('这处改好了')
		await button('全部线索').click()
		await expect(clue).toHaveCount(0)
		expect(
			(await callCreator(page, 'production.playerChapter', at)).publication,
		).toEqual(before.publication)
		await button('应用修改').click()
		await button('确认应用').click()
		await expect
			.poll(
				async () =>
					(await callCreator(page, 'production.playerChapter', at)).script,
			)
			.toContain(`@show ${left} right`)
	})
})

test('W6：成片检查在没有视觉模型时也能定位并保留跨场重复段落', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const at = { workId, chapterId: 'ch0001' }
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const lines = [
			'钥匙挂在门框上，门却从里面反锁了。',
			'她踮起脚，试着从玻璃上看清里面的动静。',
			'屋里连一盏灯都没有开，只有风在吹。',
			'半开的窗下落着一张发黄的旧车票。',
			'车票背面还留着一行铅笔写成的小字。',
			'最后一班车已经开走，不用再等我了。',
		]
		const { draft } = await callCreator(page, 'crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: at.chapterId,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
			content: {
				scenes: [chapter.scenes[0].sceneId, 'eef5f501'].map((sceneId, i) => {
					const source = `p000${i + 1}`
					const opening = i
						? ': 再次回到门口。 #0200'
						: '@bg corridor/day none\n@show alice/casual/neutral center'
					const dialogue = lines.map(
						(line, j) => `${i ? 'alice' : ''}: ${line} #0${i + 1}0${j + 1}`,
					)
					return {
						sceneId,
						sourceIds: [source],
						nvs: `scene 走廊\nsource ${source}-${source}\n\n${opening}\n${dialogue.join('\n')}\n`,
					}
				}),
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		const before = await callCreator(page, 'production.playerChapter', at)
		await callCreator(page, 'config.update', {
			providers: [],
			assignments: {
				fast: null,
				main: null,
				writing: null,
				visual: null,
				image: null,
			},
		})
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /旧校舍走廊/ })
			.click()
		await page
			.getByTestId('chapter-chain')
			.getByRole('button', { name: '成片检查' })
			.click()
		const panel = page.getByTestId('screening')
		const clue = panel.getByTestId('screening-replay')
		await panel.getByRole('button', { name: '抽看', exact: true }).click()
		await panel.getByRole('button', { name: /抽看地点与时段/ }).click()
		await expect(panel).toContainText('优先换用同一地点已有的合适背景')
		await panel.getByRole('button', { name: '全部线索' }).click()
		await panel.getByRole('button', { name: '重新检查' }).click()
		await expect(panel).toContainText('没有可用的视觉模型')
		const earlier = '前一处：第 1 场 · 走廊 · 第 1–6 行'
		const later = '后一处：第 2 场 · 走廊 · 第 2–7 行'
		await expect(clue).toContainText(earlier)
		await expect(clue).toContainText(later)
		await expect(clue).not.toContainText('eef5f501')
		await clue.click()
		await expect(panel).toContainText(earlier)
		await expect(panel).toContainText(later)
		await expect(page.getByTestId('draft-stage')).toContainText(
			'再次回到门口。',
		)
		await shot('screening-replay', panel)
		await panel.getByRole('button', { name: '没问题，下一处' }).click()
		await panel.getByRole('button', { name: '全部线索' }).click()
		await panel.getByRole('button', { name: '重新检查' }).click()
		const restore = panel.getByRole('button', { name: '恢复已保留的线索' })
		await expect(restore).toBeVisible()
		await expect(clue).toHaveCount(0)
		await restore.click()
		await expect(clue).toContainText(later)
		expect(
			(await callCreator(page, 'production.playerChapter', at)).publication,
		).toEqual(before.publication)
	})
})

test('W1：成片检查对照同一角色的相邻画面，缺任一完成帧都不能发送', async () => {
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true })
		const at = { workId, chapterId: 'ch0001' }
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const { draft } = await callCreator(page, 'crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: at.chapterId,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
			content: {
				scenes: [
					{
						sceneId: chapter.scenes[0].sceneId,
						sourceIds: ['p0001'],
						nvs: `scene 走廊
source p0001-p0001

@bg corridor/day none
@show alice/casual/smile center
: 她笑着招了招手。 #0001
@face alice/casual/neutral
alice: 你终于来了。 #0002
`,
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		await page
			.getByTestId('chapter-board')
			.getByRole('button', { name: /旧校舍走廊/ })
			.click()
		await page
			.getByTestId('chapter-chain')
			.getByRole('button', { name: '成片检查' })
			.click()
		const panel = page.getByTestId('screening')
		const clue = panel.getByTestId('screening-continuity')
		await expect(clue).toContainText('爱丽丝')
		await clue.click()
		await expect(panel).toContainText('她笑着招了招手。')
		await expect(panel).toContainText('你终于来了。')
		await panel.getByRole('button', { name: '请美术监修看画面' }).click()
		await panel.getByRole('button', { name: '在舞台取帧' }).click()
		const before = panel.getByTestId('frame-before')
		const after = panel.getByTestId('frame-after')
		await expect(after.locator('img')).toBeVisible({ timeout: 20000 })
		await expect(before.locator('img')).toBeVisible()
		await expect(panel.getByTestId('frame-next')).toHaveCount(0)
		for (const box of await panel
			.getByTestId('frame-during')
			.getByRole('checkbox')
			.all())
			await box.uncheck()
		const send = panel.getByRole('button', { name: '发送给美术监修' })
		await expect(panel).toContainText('勾选的 2 张')
		await expect(send).toBeEnabled()
		await shot('screening-continuity', panel)
		for (const frame of [before, after]) {
			const box = frame.getByRole('checkbox')
			await box.uncheck()
			await expect(send).toBeDisabled()
			await expect(panel.getByRole('alert')).toContainText('请同时勾选')
			await box.check()
			await expect(send).toBeEnabled()
		}
	})
})
test('W2：成片检查保留画外音，实拍转场，仅发送选中画面，断线仍可编辑和应用', async () => {
	test.setTimeout(180000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId, { artwork: true, failCG: true })
		const at = { workId, chapterId: 'ch0001' }
		const progress = () =>
			page.evaluate((id) => window.novelive.host.progress?.load(id), workId)
		const initial = await progress()
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const { draft } = await callCreator(page, 'crew.draft.put', {
			workId,
			kind: 'script',
			ownerId: at.chapterId,
			baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
				.rows[0].revision,
			content: {
				scenes: [
					{
						sceneId: chapter.scenes[0].sceneId,
						sourceIds: ['p0001'],
						nvs: `scene 雨夜走廊
source p0001-p0001

@bg corridor/day fade 1
alice: 画外音，先别开灯。 #0001
@bg corridor/day fade 1
@show alice/casual/neutral center
alice: 你终于来了。 #0002
@filter brightness value 0
@wait 2 #0010
@filter none
: 钥匙在手里。 #0003
@hide alice
 alice: 回声。 #0004
 @cg cg-ch0002-dawn
 : 天色微明。 #0005
 `,
					},
					{
						sceneId: 'eef5f501',
						sourceIds: ['p0002'],
						nvs: `scene 晨光
source p0002-p0002

@show alice/casual/neutral center
alice: 走吧。 #0006
@cg none
: 走廊的尽头。 #0007
`,
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef } = await callCreator(page, 'editor.previewImpact', key)
		await callCreator(page, 'editor.applyDraft', { ...key, impactRef })
		const before = await callCreator(page, 'production.playerChapter', at)
		const requests: { images: string[]; words: string; model: string }[] = []
		let offline = false
		const vision = createServer(async (req, res) => {
			if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
				res.writeHead(404).end()
				return
			}
			if (offline) {
				res
					.writeHead(401, { 'content-type': 'application/json' })
					.end(JSON.stringify({ error: { message: 'offline' } }))
				return
			}
			const body = JSON.parse(await text(req)) as {
				model: string
				messages: {
					content:
						| string
						| { type: string; text?: string; image_url?: { url: string } }[]
				}[]
			}
			const parts = body.messages.flatMap((m) =>
				typeof m.content === 'string'
					? [{ type: 'text', text: m.content }]
					: m.content,
			)
			requests.push({
				model: body.model,
				images: parts.flatMap((p) => p.image_url?.url ?? []),
				words: parts.map((p) => p.text).join(''),
			})
			const content = JSON.stringify({
				issues:
					requests.length === 1
						? [
								{
									frame: 2,
									seen: '你终于来了：画面中央出现人物。',
									reason: '人物出现时背景仍在淡入。',
									suggestion: '等背景稳定后再登场。',
								},
							]
						: [],
			})
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			for (const choice of [
				{
					index: 0,
					delta: { role: 'assistant', content },
					finish_reason: null,
				},
				{ index: 0, delta: {}, finish_reason: 'stop' },
			])
				res.write(
					`data: ${JSON.stringify({ id: 'screening', object: 'chat.completion.chunk', choices: [choice] })}\n\n`,
				)
			res.end('data: [DONE]\n\n')
		})
		vision.listen(0, '127.0.0.1')
		await once(vision, 'listening')
		try {
			const address = vision.address()
			if (!address || typeof address === 'string')
				throw new Error('Missing local model')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await page
				.getByTestId('chapter-board')
				.getByRole('button', { name: /旧校舍走廊/ })
				.click()
			await page
				.getByTestId('chapter-chain')
				.getByRole('button', { name: '成片检查' })
				.click()
			const panel = page.getByTestId('screening')
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			await expect(panel.getByRole('tab', { name: '本章' })).toHaveAttribute(
				'aria-selected',
				'true',
			)
			await expect(panel).toContainText('已核对舞台状态与重复段落')
			const placeholder = panel.getByTestId('screening-placeholder').first()
			await expect(placeholder).toContainText('需要核对的代用图')
			await expect(placeholder).not.toContainText('cg-ch0002-dawn')
			await expect(panel.getByTestId('screening-dark')).toContainText('黑场')
			await panel.getByTestId('screening-covered').click()
			await expect(panel).toContainText('天色微明。')
			await expect(panel).toContainText('走廊的尽头。')
			await button('全部线索').click()
			const voices = panel.getByTestId('screening-away')
			const voice = voices.filter({ hasText: '第 1 场 · 雨夜走廊 · 第 1 行' })
			await voice.click()
			await expect(panel).toContainText('画外音，先别开灯。')
			const frame = (phase: string) => panel.getByTestId(`frame-${phase}`)
			const shownPixels = async (phase: string) =>
				pixels(
					await frame(phase)
						.locator('img')
						.evaluate((img: HTMLImageElement) => img.src),
				)
			await button('请美术监修看画面').click()
			await button('在舞台取帧').click()
			await expect(frame('after')).toBeVisible({ timeout: 20000 })
			await expect(frame('before')).toHaveCount(0)
			await expect(frame('during')).toHaveCount(0)
			const opening = await shownPixels('after')
			expect(difference(opening, Buffer.alloc(opening.length))).toBeGreaterThan(
				10,
			)
			await button('没问题，下一处').click()
			await expect(button('上一处')).toBeEnabled()
			await button('全部线索').click()
			await button('重新检查').click()
			await expect(panel).toContainText('恢复已保留的线索')
			await expect(voice).toHaveCount(0)
			await expect(voices).toContainText([
				'第 1 场 · 雨夜走廊 · 第 5 行',
				'第 2 场 · 晨光 · 第 1 行',
			])
			await panel.getByTestId('screening-transition').click()
			await expect(page.getByTestId('draft-stage')).toContainText(
				'画外音，先别开灯。',
			)
			await button('请美术监修看画面').click()
			await button('在舞台取帧').click()
			await expect(frame('during')).toBeVisible({ timeout: 20000 })
			await expect(frame('wait')).toBeVisible()
			const black = await shownPixels('wait')
			expect(difference(black, Buffer.alloc(black.length))).toBeLessThan(3)
			expect(difference(black, await shownPixels('after'))).toBeGreaterThan(10)
			expect(difference(black, await shownPixels('next'))).toBeGreaterThan(10)
			await frame('wait').getByRole('checkbox').uncheck()
			await frame('next').getByRole('checkbox').uncheck()
			await frame('during').getByRole('checkbox').uncheck()
			await expect(panel).toContainText('本地离线模型 / 离线文字')
			await expect(panel).toContainText('勾选的 2 张')
			const shown = await Promise.all(['before', 'after'].map(shownPixels))
			expect(difference(opening, shown[0])).toBeLessThan(3)
			expect(difference(shown[0], shown[1])).toBeGreaterThan(3)
			expect(requests).toEqual([])
			await shot('screening-frames', panel)
			await button('发送给美术监修').click()
			const opinion = panel.getByTestId('screening-opinion')
			await expect(opinion).toContainText('等背景稳定后再登场。')
			await expect(opinion).toBeInViewport({ ratio: 0.99 })
			expect(requests).toHaveLength(1)
			expect(requests[0].model).toBe('离线文字')
			expect(requests[0].words).not.toContain('钥匙在手里')
			expect(requests[0].images).toHaveLength(2)
			for (const [i, image] of requests[0].images.entries())
				expect(difference(shown[i], await pixels(image))).toBeLessThan(3)
			await shot('screening-opinion', opinion)
			await button('发送给美术监修').click()
			await expect(panel).toContainText('所选画面看过未发现问题')
			offline = true
			await button('发送给美术监修').click()
			await expect(panel.getByRole('alert')).toContainText('画面未检查')
			await expect(panel).not.toContainText('看过未发现问题')
			expect(await progress()).toEqual(initial)
			expect(
				(await callCreator(page, 'production.playerChapter', at)).publication,
			).toEqual(before.publication)
			await button('全部线索').click()
			await expect(panel).toContainText('已核对舞台状态与重复段落 · 7 句')
			await page
				.getByTestId('scene')
				.first()
				.getByRole('textbox', { name: '第 2 行', exact: true })
				.fill('灯终于亮了。')
			await button('应用修改').click()
			await button('确认应用').click()
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'production.playerChapter', at)).script,
				)
				.toContain('灯终于亮了。')
			expect(await progress()).toEqual(initial)
		} finally {
			vision.closeAllConnections()
			await new Promise<void>((resolve) => vision.close(() => resolve()))
		}
	})
})
