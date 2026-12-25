import { once } from 'node:events'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { textSse } from '../fixtures/kernel-sse'
import { callCreator, installV8Work, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('走进故事：自己写的人开场，说话后故事接着走，回头另走一条，退出后能接上；导入的作品包也能走进去', async () => {
	await onStudio(test.info(), async (page, { workId, projectDir }) => {
		await publishV8Chapter(page, workId)
		const { bible } = await callCreator(page, 'bibleAssets.list', { workId })
		const alice = bible.character[0].name
		const turns: string[] = []
		const replies = [
			`${alice}：「你是谁？」\n#时地 夜 · 码头\n#记 ${alice}见到了我\n#可以 我叫小林|（后退一步）|你又是谁`,
			`${alice}：「小林，跟我来。」\n#得 提灯：她递给我的\n#可以 好|不去|（点头）`,
			`@bg none\n${alice}：「那就算了。」\n守塔人：「站住。」\n#时地 夜 · 灯塔下\n#可以 等等|再见|（转身）`,
			`${alice}：「又是陌生人。」\n#可以 嗯|不是|（沉默）`,
		]
		const server = createServer(async (req, res) => {
			const body = (await buffer(req)).toString()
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
			await panel.getByText('我', { exact: true }).click()
			await expect(panel).toContainText('提灯')
			await panel.getByText('回看', { exact: true }).click()
			await panel.getByRole('button', { name: /你是谁？/ }).click()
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
		} finally {
			server.close()
		}
	})
})
