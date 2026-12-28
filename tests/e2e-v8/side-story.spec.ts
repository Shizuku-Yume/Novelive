import { once } from 'node:events'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { expect, test } from '@playwright/test'
import { textSse } from '../fixtures/kernel-sse'
import { callCreator, installV8Work, publishV8Chapter } from './support/project'
import { configureCrew, onStudio } from './support/studio'

test('W4 · 工程和安装包选段，改稿后手动发布并在离线播放器读完', async () => {
	test.setTimeout(300000)
	await onStudio(test.info(), async (page, { workId, projectDir }, shot) => {
		await publishV8Chapter(page, workId)
		const root = dirname(projectDir)
		const at = { workId, chapterId: 'ch0001' }
		const before = await callCreator(page, 'production.playerChapter', at)
		const { volumeId } = await callCreator(page, 'workflow.get', { workId })
		const { book } = await installV8Work(
			page,
			projectDir,
			workId,
			volumeId,
			join(root, 'original.novelive'),
		)
		const replies = [
			'一艘小船靠了岸。\n#可以 向东走|向西走|原地等候',
			'东岸独有的钟声。\n#可以 回头|再走一步',
			'西岸传来了歌声。\n#记 幕后记录不入书\n#可以 再见|跟着唱',
			'潮水退了。\n#可以 走吧|等等',
		]
		let calls = 0
		const server = createServer(async (req, res) => {
			calls++
			const body = (await buffer(req)).toString()
			const reply = body.includes('#可以') ? replies.shift() : '无'
			res
				.writeHead(reply ? 200 : 500, { 'content-type': 'text/event-stream' })
				.end(reply && (await textSse(reply).text()))
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const address = server.address()
			if (!address || typeof address === 'string')
				throw new Error('离线模型未启动')
			await configureCrew(page, `http://127.0.0.1:${address.port}`)
			await callCreator(page, 'config.update', { projectDir: root })
			const b = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const options = page.getByTestId('story-options')
			const line = page.getByTestId('story-line')
			const listen = () =>
				expect(async () => {
					if (!(await options.isVisible())) await line.click()
					await expect(options).toBeVisible({ timeout: 300 })
				}).toPass()
			const start = async () => {
				await page.getByRole('radio', { name: '自己写一个' }).click()
				await page.getByRole('textbox', { name: '名字' }).fill('渡客')
				await page.getByTestId('story-scene').first().click()
				await listen()
				await options
					.getByRole('button', { name: '先看看，让事情继续' })
					.click()
			}
			const readSaves = async (version?: number) => {
				const source = version ? { workId, version } : { workId }
				const { runs } = await callCreator(page, 'story.runs', source)
				return Promise.all(
					runs.map(({ runId }) =>
						callCreator(page, 'story.load', { ...source, runId }),
					),
				)
			}
			await page
				.getByTestId('shell-current-work')
				.getByRole('link', { name: /作品页/ })
				.click()
			await b('进入故事').click()
			await start()
			await expect(line).toContainText('小船靠了岸')
			await listen()
			await options.getByRole('button', { name: '向东走' }).click()
			await expect(line).toContainText('东岸独有')
			await listen()
			await b('回看与现状').click()
			await page
				.getByTestId('story-panel')
				.getByRole('button', { name: /小船靠了岸/ })
				.click()
			await b('从这句之后另走').click()
			await listen()
			const input = page.getByRole('textbox', { name: '说话或行动' })
			await input.fill('向西走')
			await input.press('Enter')
			await expect(line).toContainText('西岸传来了歌声')
			await listen()
			await b('回看与现状').click()
			const saves = await readSaves()
			expect(saves).toHaveLength(2)
			await b('整理成番外').click()
			const drawer = page.getByTestId('story-side')
			await drawer.getByRole('button', { name: /小船靠了岸/ }).click()
			await drawer.getByRole('button', { name: /西岸传来了歌声/ }).click()
			await b('预览').click()
			await drawer.getByRole('checkbox', { name: /向西走/ }).uncheck()
			await expect(drawer).not.toContainText(/东岸独有|幕后记录|旧校舍/)
			const title = '西岸小记'
			await drawer.getByRole('textbox', { name: '番外名' }).fill(title)
			await shot('story-side-preview', drawer)
			const count = calls
			await b('生成番外草稿').click()
			const card = page.getByTestId('library-book').filter({ hasText: title })
			await card.getByRole('button', { name: '去制作台' }).click()
			const side = (await callCreator(page, 'library.list', {})).works.find(
				(w) => w.title === title,
			)
			if (!side?.project) throw new Error('未在书库找到番外')
			const target = { workId: side.workId, chapterId: 'ch0001' }
			await b('剧本').click()
			const script = page.getByTestId('script')
			await expect(script.getByTestId('script-line')).toHaveCount(2)
			await script
				.getByRole('textbox', { name: '第 1 行', exact: true })
				.fill('最后一艘小船靠了岸。')
			await expect(script.getByText('已暂存', { exact: true })).toBeVisible()
			await b('应用修改').click()
			await b('确认应用').click()
			await expect(b('发布番外')).toBeEnabled()
			expect(
				(await callCreator(page, 'workflow.publication', target)).published,
			).toBe(false)
			await shot('story-side-edit', script)
			await b('发布番外').click()
			await expect
				.poll(
					async () =>
						(await callCreator(page, 'workflow.publication', target)).published,
				)
				.toBe(true)
			const published = await callCreator(
				page,
				'production.playerChapter',
				target,
			)
			expect(published.script).toContain('最后一艘小船')
			expect(JSON.stringify(published)).not.toMatch(
				/旧校舍|向西走|东岸独有|幕后记录/,
			)
			await page.getByTestId('open-studio').click()
			await b('导出与分享').click()
			await expect(page.getByTestId('export-chapter')).toContainText('含正文')
			await shot('story-side-export')
			const sidePlan = await callCreator(page, 'workflow.get', {
				workId: side.workId,
			})
			const { book: sideBook } = await installV8Work(
				page,
				side.project.directory,
				side.workId,
				sidePlan.volumeId,
				join(root, 'side.novelive'),
			)
			await page.getByRole('link', { name: '书库' }).click()
			const installed = page.getByRole('tab', {
				name: '导入的作品',
				exact: true,
			})
			await installed.click()
			await card.getByRole('button', { name: '开始游玩' }).click()
			const firstLine = '最后一艘小船靠了岸'
			const lastLine = '西岸传来了歌声'
			const advance = async (text: string, key = 'PageDown') => {
				await expect(page.locator('.nl-text-display')).toContainText(text)
				await expect(page.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await page.keyboard.down(key)
				if (key !== 'PageDown') {
					await expect(page.getByText('全书完')).toBeFocused()
					await page.keyboard.down(key)
				}
				await page.keyboard.up(key)
			}
			const finish = async (key = 'PageDown') => {
				await advance(lastLine, key)
				await expect(
					page.getByRole('heading', { name: '全书完' }),
				).toBeVisible()
				await expect(page.locator('.nl-text-display')).toContainText(lastLine)
				await expect(b('重新播放')).toBeVisible()
				await expect(b('回到书库')).toBeVisible()
				await expect(b('自动')).toHaveCount(0)
				await expect(b('菜单')).toBeVisible()
				if (key === 'Space') await shot('player-complete-ending')
				await page.keyboard.press('Tab')
				await expect(b('重新播放')).toBeFocused()
				if (key === 'Space') await shot('player-complete-replay')
				await page.keyboard.press('Tab')
				await expect(b('回到书库')).toBeFocused()
			}
			await advance(firstLine)
			await finish('Enter')
			await shot('story-side-offline')
			expect(calls).toBe(count)
			expect(await readSaves()).toEqual(saves)
			expect(
				(await callCreator(page, 'production.playerChapter', at)).script,
			).toBe(before.script)
			await b('进入故事').click()
			await expect(
				page.getByRole('radio', { name: '自己写一个' }),
			).toBeVisible()
			expect(await page.evaluate(() => history.state.usr.story)).toEqual({
				workId: side.workId,
				version: sideBook.version,
			})
			await b('返回').click()
			await finish()
			await b('回到书库').click()
			await page.getByRole('tab', { name: '我的工程', exact: true }).click()
			await card.getByRole('button', { name: '开始游玩' }).click()
			await advance(firstLine)
			await finish('Space')
			await shot('player-complete-library')
			await b('菜单').click()
			await b('返回游戏').click()
			await expect(page.getByText('全书完')).toBeFocused()
			await b('重新播放').click()
			await advance(firstLine)
			await advance(lastLine)
			await expect(page.getByText('重看结束')).toBeVisible()
			await expect(b('进入故事')).toHaveCount(0)
			await b('菜单').click()
			await b('返回书库').click()
			await installed.click()
			await page
				.getByTestId('library-book')
				.filter({ hasText: book.title })
				.getByRole('button', { name: '进入故事' })
				.click()
			await start()
			await expect(line).toContainText('潮水退了')
			await listen()
			await b('回看与现状').click()
			const packageSaves = await readSaves(book.version)
			await b('整理成番外').click()
			const only = drawer.getByRole('button', { name: /潮水退了/ })
			await only.click()
			await only.click()
			await b('预览').click()
			await drawer.getByRole('textbox', { name: '番外名' }).fill('退潮时分')
			await b('生成番外草稿').click()
			await expect(
				page.getByTestId('library-book').filter({ hasText: '退潮时分' }),
			).toBeVisible()
			expect(await readSaves(book.version)).toEqual(packageSaves)
			expect(await readSaves()).toEqual(saves)
		} finally {
			server.close()
		}
	})
})
