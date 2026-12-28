import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import type { DirectionReply } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { startW4OfflineModelServer } from '../e2e/support/agent-crew-w4-mock-server'
import { callCreator, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

const pose = 'alice/casual/turn'
const proposal: DirectionReply = {
	reason: '让她先转过身，再对来人开口。',
	needArt: [
		{
			assetId: pose,
			baseAssetId: 'alice/casual/neutral',
			kind: 'pose',
			name: '爱丽丝回身',
			description: '爱丽丝回身望向来人，手里仍提着灯。',
			reason: '现有立绘都是正面站姿。',
		},
	],
	groups: [
		{
			reason: '先用短促的震动提示脚步声。',
			ops: [{ op: 'impact', atLineId: '0002', duration: 0.2, strength: 0.25 }],
		},
		{
			reason: '开口前回过身。',
			ops: [{ op: 'expression', atLineId: '0002', asset: pose }],
		},
	],
}

const rain = 'corridor/rain'
const twoOffers: DirectionReply = {
	...proposal,
	needArt: [
		...proposal.needArt,
		{
			assetId: rain,
			baseAssetId: 'corridor/day',
			kind: 'background',
			name: '走廊雨夜',
			description: '夜色中的旧校舍走廊，玻璃窗上淌着雨水。',
			reason: '来人推门，夜色加深。',
		},
	],
	groups: [
		...proposal.groups,
		{
			reason: '来人推门时切换走廊背景。',
			ops: [{ op: 'background', atLineId: '0002', asset: rain }],
		},
	],
}

// Override only the selection director. The image transport, draft, previews,
// project asset store and authorization receipts go through the real handlers.
async function offlineDirector(reply: DirectionReply) {
	const models = await startW4OfflineModelServer()
	const server = createServer(async (req, res) => {
		const body = await buffer(req)
		if (
			req.url?.endsWith('/chat/completions') &&
			body.includes('选段演出导演')
		) {
			res.writeHead(200, { 'content-type': 'text/event-stream' })
			for (const done of [false, true]) {
				const chunk = {
					id: 'chatcmpl-direction-art',
					object: 'chat.completion.chunk',
					choices: [
						{
							index: 0,
							delta: done
								? {}
								: { role: 'assistant', content: JSON.stringify(reply) },
							finish_reason: done ? 'stop' : null,
						},
					],
				}
				res.write(`data: ${JSON.stringify(chunk)}\n\n`)
			}
			res.end('data: [DONE]\n\n')
			return
		}
		const response = await fetch(models.baseUrl + req.url, {
			method: 'POST',
			headers: {
				'content-type': req.headers['content-type'] ?? 'application/json',
			},
			body: new Uint8Array(body),
		})
		res.writeHead(response.status, {
			'content-type':
				response.headers.get('content-type') ?? 'application/json',
		})
		res.end(Buffer.from(await response.arrayBuffer()))
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('离线服务未启动')
	return {
		baseUrl: `http://127.0.0.1:${address.port}`,
		models,
		async close() {
			models.releaseHeldImages()
			await server[Symbol.asyncDispose]()
			await models.close()
		},
	}
}

test('演出补图：按勾选确认，离开后继续对照，只把选中的图和演出写进草稿', async () => {
	await drawAndAdopt(false)
})

test('演出补图：两张只画一张，绘制中重进，画好后直接采用已确认的选项', async () => {
	await drawAndAdopt(true)
})

async function drawAndAdopt(subset: boolean) {
	test.setTimeout(180000)
	await onStudio(test.info(), async (page, { workId }, shot) => {
		await publishV8Chapter(page, workId)
		const fixture = await offlineDirector(subset ? twoOffers : proposal)
		try {
			await configureCrew(page, fixture.baseUrl)
			const { models } = fixture
			const sent = () =>
				models.requests.filter((request) => request.roleHint === 'image').length
			const at = { workId, chapterId: 'ch0001' }
			const original = (await callCreator(page, 'editor.snapshot', at)).chapter
			const draft = async () =>
				(
					await callCreator(page, 'crew.draft.get', {
						workId,
						kind: 'script',
						ownerId: at.chapterId,
						baseRevision: (
							await callCreator(page, 'crew.chapters', { workId })
						).rows[0].revision,
					})
				).draft?.content.scenes?.[0].nvs
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const inspector = page.getByTestId('direction-inspector')
			const art = page.getByTestId('direction-art')
			const compare = page.getByTestId('direction-art-compare')
			await button('剧本').click()
			await button('预览编辑').click()
			await page.getByRole('textbox', { name: '第 2 行', exact: true }).click()
			await inspector
				.getByRole('textbox', { name: '给导演的要求' })
				.fill('爱丽丝开口前要转身。')
			await button('请导演改').click()
			await expect(art).toContainText('正面站姿')
			const check = art.getByRole('checkbox', { name: /爱丽丝回身/ })
			const background = art.getByRole('checkbox', { name: /走廊雨夜/ })
			const impact = inspector.getByRole('checkbox', { name: /短促的震动/ })
			if (subset) {
				await expect(button('画新图 · 2 张')).toBeEnabled()
				await background.uncheck()
			}
			await check.uncheck()
			await expect(button('采用到草稿')).toBeEnabled()
			await check.check()
			if (subset) await impact.uncheck()
			const draw = button('画新图 · 1 张')
			await draw.click()
			await expect(page.getByRole('dialog')).toContainText('确认新画 1 张图？')
			await expect(page.getByRole('dialog')).toContainText('爱丽丝回身')
			await expect(page.getByRole('dialog')).not.toContainText('走廊雨夜')
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '取消' })
				.click()
			expect(sent()).toBe(0)
			models.holdNextImages(true)
			await draw.click()
			await button('确认绘制').click()
			await models.waitForHeldImage()
			await expect(art.getByRole('progressbar')).toBeVisible()
			await button('返回修改').click()
			const resume = page.getByTestId('direction-art-resume')
			await expect(resume).toContainText('绘制中')
			if (subset) {
				await resume.click()
				await expect(art.getByRole('progressbar')).toBeVisible()
				await expect(art).toContainText('已画好 0 / 1 张')
				await expect(check).toBeChecked()
				await expect(background).not.toBeChecked()
				await expect(impact).not.toBeChecked()
				await expect(button('停止')).toBeEnabled()
				await expect(art).not.toContainText('台词或素材已改动')
				await expect(inspector.getByRole('alert')).toHaveCount(0)
				expect(sent()).toBe(1)
				models.releaseHeldImages()
				await expect(button('采用到草稿')).toBeEnabled({ timeout: 30000 })
				await expect(draw).toHaveCount(0)
				await expect(art).not.toContainText('台词或素材已改动')
				await expect(impact).not.toBeChecked()
				await expect(background).not.toBeChecked()
				await expect(check).toBeChecked()
				const {
					plans: [plan],
				} = await callCreator(page, 'direction.openArt', at)
				expect(plan.art.targets.map(({ status }) => status).sort()).toEqual([
					'missing',
					'ready',
				])
				expect(await draft()).toBeUndefined()
				await button('采用到草稿').click()
				await expect.poll(draft).toContain('@face alice/casual/edit-')
				expect(await draft()).not.toContain('@bg corridor/edit-')
				await expect(resume).toContainText('走廊雨夜')
				await expect(resume).not.toContainText('爱丽丝回身')
				expect(
					(await callCreator(page, 'editor.snapshot', at)).chapter.scenes,
				).toEqual(original.scenes)
				expect(sent()).toBe(1)
				return
			}
			models.releaseHeldImages()
			await expect(resume).toContainText('已画好 1 张', { timeout: 30000 })
			const {
				plans: [ready],
			} = await callCreator(page, 'direction.openArt', at)
			await expect(
				callCreator(page, 'direction.adoptArt', {
					...at,
					baseRevision: (await callCreator(page, 'crew.chapters', { workId }))
						.rows[0].revision,
					scenes: original.scenes.map(({ sceneId, sourceIds, nvs }) => ({
						sceneId,
						sourceIds,
						nvs,
					})),
					sceneId: ready.sceneId,
					fromLineId: ready.fromLineId,
					toLineId: ready.toLineId,
					planId: ready.art.planId,
					revision: ready.art.revision,
					basis: ready.basis,
					groups: ready.groups,
				}),
			).rejects.toThrow('重新预览')
			expect(await draft()).toBeUndefined()
			await resume.click()
			await art.getByRole('button', { name: '对照新图' }).click()
			await expect(
				compare.locator('[data-compare-option="candidate"]'),
			).toHaveAttribute('aria-pressed', 'true')
			await expect(compare.locator('img')).toHaveCount(2)
			await compare.locator('[data-compare-option="current"]').click()
			await expect(check).not.toBeChecked()
			await compare.locator('[data-compare-option="candidate"]').click()
			await expect(check).toBeChecked()
			await button('现在').click()
			await expect(page.getByTestId('draft-stage')).toContainText('你终于来了')
			await button('改后').click()
			await expect(page.getByTestId('draft-stage')).toContainText('你终于来了')
			await shot('direction-art-compare', compare)
			await page.keyboard.press('Escape')
			await expect(compare).toHaveCount(0)
			await expect(art).toBeVisible()
			await button('重画这张').click()
			await page
				.getByRole('dialog')
				.getByRole('button', { name: '取消' })
				.click()
			expect(await draft()).not.toEqual(
				expect.stringContaining('@face alice/casual/edit-'),
			)
			await button('采用到草稿').click()
			await expect.poll(draft).toContain('@face alice/casual/edit-')
			expect(
				(await callCreator(page, 'editor.snapshot', at)).chapter.scenes,
			).toEqual(original.scenes)
			await expect(resume).toHaveCount(0)
			expect(sent()).toBe(1)
		} finally {
			await fixture.close()
		}
	})
}
