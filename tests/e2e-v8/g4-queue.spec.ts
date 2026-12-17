import assert from 'node:assert/strict'
import { expect, test } from '@playwright/test'
import { callCreator } from './support/project'
import { localCrew, onStudio } from './support/studio'

test('G4 4、5、11 / R608、609 / S31 / C08：队列操控与执行投影同源', async () => {
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot) => {
			page.setDefaultTimeout(12000)
			const button = (name: string) =>
				page.getByRole('button', { name, exact: true })
			const board = page.getByTestId('chapter-board')
			const studio = page.getByTestId('studio')
			const chain = page.getByTestId('chapter-chain')
			const work = (title: string) =>
				page.getByTestId('queue-work').filter({ has: button(title) })
			const first = work('雾港夜色')
			const second = work('第二卷 海港灯影')
			const queue = () => callCreator(page, 'crew.queue', {})
			const entry = async (id = workId) => {
				const row = (await queue()).entries.find((e) => e.workId === id)
				assert(row, '作品不在真实队列中')
				return row
			}
			const priority = async (id = workId) =>
				(await callCreator(page, 'crew.chapters', { workId: id })).rows[1]
					.priorityOrder
			const chapter = board.getByRole('button', { name: /雨中的提灯/ })
			const server = await localCrew(page)
			try {
				await chapter.click()
				await button('优先制作').click()
				await expect.poll(() => priority()).toBe(1)
				await expect(button('取消优先')).toBeVisible()
				await studio
					.getByText('第二卷 海港灯影', { exact: true })
					.first()
					.click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					'海港灯影',
				)
				await chapter.click()
				await expect(button('优先制作')).toBeVisible()
				expect(await priority(secondWorkId)).toBeNull()
				await studio.getByText('第一卷', { exact: true }).first().click()
				await expect(page.getByTestId('shell-current-work')).toContainText(
					'雾港夜色',
				)
				await chapter.click()
				await expect(button('取消优先')).toBeVisible()
				await shot('g4-priority', button('取消优先'))
				await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				for (const id of [workId, secondWorkId])
					await callCreator(page, 'crew.start', {
						workId: id,
						autoStart: false,
					})
				await button('打开制作队列').click()
				await expect(
					page
						.getByTestId('waiting-works')
						.getByRole('button', { name: '立即停止' }),
				).toHaveCount(2)
				await first.getByRole('button', { name: '章节优先' }).click()
				const chapterList = first.getByTestId('queue-chapters')
				await chapterList.getByRole('button', { name: /雨中的提灯/ }).click()
				await chapterList.getByRole('button', { name: '取消优先' }).click()
				await expect.poll(() => priority()).toBeNull()
				await expect(
					chapterList.getByRole('button', { name: '优先制作' }),
				).toBeVisible()
				expect((await queue()).activeWorkId).toBeNull()
				await shot('g4-waiting')
				await first.getByRole('button', { name: '立即停止' }).click()
				await expect
					.poll(() => entry())
					.toMatchObject({
						manualStop: true,
						resumeAction: 'all',
						eligible: false,
						resumeRefs: [],
						activeTaskIds: [],
						state: 'paused',
					})
				expect(await entry(secondWorkId)).toMatchObject({
					manualStop: false,
					state: 'queued',
					eligible: true,
				})
				await expect(
					second.getByRole('button', { name: '立即停止' }),
				).toBeVisible()
				await second.getByRole('button', { name: '立即停止' }).click()
				await expect
					.poll(() => entry(secondWorkId))
					.toMatchObject({
						manualStop: true,
						resumeRefs: [],
						activeTaskIds: [],
						state: 'paused',
					})
				expect(server.requests).toHaveLength(0)
				await page.getByTestId('open-studio').click()
				await expect(page.getByTestId('studio-stopped')).toBeVisible()
				await chapter.click()
				await expect(
					chain.getByRole('button', { name: '优先制作' }),
				).toBeVisible()
				await expect(
					chain.getByRole('button', { name: '恢复本章制作' }),
				).toHaveCount(0)
				await button('打开制作队列').click()
				server.holdNextImages(true)
				await first.getByRole('button', { name: '继续制作' }).click()
				await server.waitForHeldImage(50000)
				const active = page.getByRole('region', {
					name: '当前占用制作槽的作品',
				})
				expect((await queue()).activeWorkId).toBe(workId)
				const overview = await callCreator(page, 'crew.overview', { workId })
				const painter = overview.roles.find((role) => role.role === 'painter')
				assert(painter?.detail, '正在出图的会话没有动作投影')
				expect(painter).toMatchObject({
					status: 'running',
					detail: '首章视觉与画风定调',
				})
				expect(overview.preparation).toContainEqual(
					expect.objectContaining({
						stepId: 'first_chapter_visual',
						status: 'running',
					}),
				)
				const crew = page.getByTestId('studio-crew-scroll')
				await expect(crew).toContainText(painter.detail)
				await expect(active.getByTestId('queue-action')).toContainText(
					painter.detail,
				)
				await shot('g4-active')
				await page.getByRole('link', { name: '书库', exact: true }).click()
				const book = page
					.getByTestId('library-book')
					.filter({ has: button('雾港夜色') })
				await expect(book).toContainText(painter.detail)
				await shot('g4-library')
				const settings = page.getByTestId('settings')
				for (const [language, locale, openQueue, action] of [
					[
						'English',
						'en',
						'Open production queue',
						'Setting the first chapter’s art direction',
					],
					['日本語', 'ja', '制作キューを開く', '第1章のビジュアルと画風を決定'],
					['繁體中文', 'zh-TW', '開啟製作佇列', '首章視覺與畫風定調'],
					['简体中文', 'zh-CN', '打开制作队列', painter.detail],
				]) {
					await page
						.getByRole('link', { name: /^(设置|設定|Settings)$/ })
						.click()
					await settings
						.getByRole('tab', { name: language, exact: true })
						.click()
					await settings
						.getByRole('button', { name: /^(保存|Save|儲存)$/ })
						.click()
					await expect(page.locator('html')).toHaveAttribute('lang', locale)
					await button(openQueue).click()
					await expect(crew).toContainText(action)
					await expect(page.getByTestId('queue-action')).toContainText(action)
				}
				await active.getByRole('button', { name: '立即停止' }).click()
				await expect
					.poll(() => entry())
					.toMatchObject({
						manualStop: true,
						eligible: false,
						activeTaskIds: [],
					})
				await expect(active).toHaveCount(0)
				const request = (await entry()).resumeRefs.find(
					(ref) => ref.resultUnknown,
				)
				assert(request?.requestKey, '未知结果没有原请求身份')
				const itemId = request.requestKey
				const getRequest = () =>
					callCreator(page, 'crew.item', { workId, itemId })
				expect(await getRequest()).toMatchObject({
					status: 'open',
					actions: ['retry'],
					target: { id: request.executionId },
				})
				expect(request).toMatchObject({
					executionId: expect.any(String),
					requestKey: expect.any(String),
					resultUnknown: true,
				})
				expect((await entry()).resumeAction).toBeUndefined()
				const count = server.requests.length
				server.releaseHeldImages()
				const unknown = first.getByTestId('queue-unknown')
				await expect(unknown).toHaveCount(1)
				await expect(unknown).not.toContainText(request.executionId)
				await expect(unknown).not.toContainText(itemId)
				await expect(
					first.getByRole('button', { name: '继续制作' }),
				).toHaveCount(0)
				await page.getByTestId('open-studio').click()
				await expect(page.getByTestId('studio-unknown')).toBeVisible()
				await expect(button('核对并重试')).toHaveCount(0)
				await button('去制作队列').click()
				const review = unknown.getByRole('button', { name: '核对并重试' })
				await expect(unknown).toContainText('主视觉')
				// F2/F11：从制作台的真实 HashRouter 路由定位，不激活重试，也不清除停止。
				const locate = async (id: string, key?: string) => {
					const params = new URLSearchParams({ workId: id })
					if (key) params.set('requestKey', key)
					const hash = `#/queue?${params.toString()}`
					await page.evaluate((value) => {
						window.location.hash = value
					}, hash)
					await page.waitForURL((url) => url.hash === hash)
				}
				const dialog = page.getByRole('dialog')
				const before = await queue()
				await locate(workId, itemId)
				await expect(review).toBeFocused()
				await expect(review).toBeInViewport()
				await expect(dialog).toHaveCount(0)
				await locate(secondWorkId)
				await expect(
					second
						.locator('[tabindex="-1"]')
						.filter({ has: button('第二卷 海港灯影') }),
				).toBeFocused()
				await locate(workId, 'no-such-request')
				await expect(first.getByText('这条请求已不再待处理。')).toBeVisible()
				await expect(review).not.toBeFocused()
				await expect(dialog).toHaveCount(0)
				await locate(workId)
				await expect(review).toBeFocused()
				await expect(dialog).toHaveCount(0)
				expect(await queue()).toEqual(before)
				expect(server.requests).toHaveLength(count)
				await review.click()
				await expect(dialog).toContainText('重复计费')
				await expect(dialog).toContainText('继续制作后执行')
				await shot('g4-unknown')
				await dialog.getByRole('button', { name: '取消' }).click()
				await expect(dialog).toHaveCount(0)
				expect((await entry()).resumeRefs).toContainEqual(request)
				expect((await getRequest()).status).toBe('open')
				expect(server.requests).toHaveLength(count)
				await unknown.getByRole('button', { name: '核对并重试' }).click()
				await dialog.getByRole('button', { name: '确认重试' }).click()
				await expect(unknown).toHaveCount(0)
				expect((await getRequest()).status).toBe('resolved')
				await locate(workId, itemId)
				await expect(first.getByText('这条请求已不再待处理。')).toBeVisible()
				await expect(dialog).toHaveCount(0)
				expect(server.requests).toHaveLength(count)
				await locate(workId)
				const held = await entry()
				expect(held).toMatchObject({
					manualStop: true,
					resumeAction: 'all',
					eligible: false,
					state: 'paused',
					activeTaskIds: [],
				})
				expect(
					held.resumeRefs.some((ref) => ref.requestKey === request.requestKey),
				).toBe(false)
				await expect(first).toContainText('继续制作后执行')
				expect(server.requests).toHaveLength(count)
				expect((await queue()).activeWorkId).toBeNull()
				await expect(
					first.getByRole('button', { name: '继续制作' }),
				).toBeVisible()
				await shot('g4-held')
				const images = () =>
					server.requests.filter((r) => r.roleHint === 'image')
				const beforeRetry = images().length
				server.holdNextImages(true)
				await first.getByRole('button', { name: '继续制作' }).click()
				await server.waitForHeldImage(50000)
				expect(images()).toHaveLength(beforeRetry + 1)
				expect((await queue()).activeWorkId).toBe(workId)
				expect((await getRequest()).status).toBe('resolved')
				await active.getByRole('button', { name: '立即停止' }).click()
				await expect
					.poll(() => entry())
					.toMatchObject({
						manualStop: true,
						eligible: false,
						activeTaskIds: [],
					})
				server.releaseHeldImages()
				expect(images()).toHaveLength(beforeRetry + 1)
				expect(
					(await entry()).resumeRefs.some((ref) => ref.requestKey === itemId),
				).toBe(false)
			} finally {
				server.releaseHeldImages()
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})

test('G4 4 / R608、609：只从有中断记录的章恢复，旧执行结清且相邻章不变', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			page.setDefaultTimeout(12000)
			const server = await localCrew(page)
			try {
				const rows = async () =>
					(await callCreator(page, 'crew.chapters', { workId })).rows
				const [first] = await rows()
				const entry = async () => {
					const row = (await callCreator(page, 'crew.queue', {})).entries.find(
						(item) => item.workId === workId,
					)
					assert(row, '定章任务未进入制作队列')
					return row
				}
				// 新卷未经资料整理便单独重做首章，离线编剧无法交付有效剧本，留下真实定章中断。
				await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				const second = (await rows())[1]
				await callCreator(page, 'workflow.chapter.retry', {
					workId,
					chapterId: first.chapterId,
					startProduction: true,
				})
				await expect.poll(entry).toMatchObject({
					state: 'needs_attention',
					resumeRequired: true,
					manualStop: false,
					resumeRefs: [
						{ chapterId: first.chapterId, reason: 'needs_attention' },
					],
				})
				const [original] = (await entry()).resumeRefs
				const item = () =>
					callCreator(page, 'crew.item', {
						workId,
						itemId: original.executionId,
					})
				expect(await item()).toMatchObject({
					status: 'open',
					chapterId: first.chapterId,
					actions: ['resume'],
				})
				const board = page.getByTestId('chapter-board')
				const detail = page.getByTestId('chapter-chain')
				const resume = detail.getByRole('button', { name: '恢复本章制作' })
				await board.getByRole('button', { name: /雨中的提灯/ }).click()
				await expect(
					detail.getByRole('button', { name: '优先制作' }),
				).toBeVisible()
				await expect(resume).toHaveCount(0)
				await board.getByRole('button', { name: /旧校舍走廊/ }).click()
				await expect(resume).toBeVisible()
				await shot('g4-resume', resume)
				const before = server.requests.length
				await resume.click()
				await expect.poll(async () => (await item()).status).toBe('resolved')
				await expect.poll(entry).toMatchObject({
					resumeRequired: true,
					manualStop: false,
					resumeRefs: [
						{
							chapterId: first.chapterId,
							taskId: original.taskId,
							reason: 'needs_attention',
						},
					],
				})
				expect((await entry()).resumeRefs[0].executionId).not.toBe(
					original.executionId,
				)
				expect(server.requests.length).toBeGreaterThan(before)
				expect((await rows())[1]).toEqual(second)
			} finally {
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
