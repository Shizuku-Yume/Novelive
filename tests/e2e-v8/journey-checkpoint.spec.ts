// 47D / W4：补原有 spec 没有走到的「正式发布后停候，再继续到下一章」。
// 作品、离线请求、发布、事项、回执和播放器均用真实 Creator。
import { expect, test } from '@playwright/test'
import { checkpointModels, checks } from './support/journey-models'
import { callCreator } from './support/project'
import { namedButton } from './support/render-audit'
import { onStudio } from './support/studio'

test('W4 / S19 S20 · 发布首章才停候，重开原检查点，确认后才处理第二章', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			page.setDefaultTimeout(12000)
			const button = (name: string) => namedButton(page, name)
			const server = await checkpointModels(page)
			try {
				// 为旅程设置逐章制作和首章末检查，不接管运行或决策返回。
				const plan = await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
					batchingMode: 'chapter_by_chapter',
				})
				const [first, second] = (
					await callCreator(page, 'crew.chapters', { workId })
				).rows
				const note = '首章停一下，听远处的雨声'
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'chapter',
					scopeId: first.chapterId,
					planRevision: plan.planRevision,
					steps: [
						...checks.map(([stepId, requirement]) => ({
							stepId,
							requirement,
							kind: 'custom_check' as const,
							role: 'reviewer' as const,
							enabled: true,
							gate: 'auto' as const,
						})),
						{
							stepId: 'chapter_publish',
							role: 'producer',
							enabled: true,
							gate: 'auto',
							pauseAfter: true,
							pauseNote: note,
						},
					],
				})
				const readPlan = () =>
					callCreator(page, 'workflow.get', {
						workId,
						chapterId: first.chapterId,
					})
				const configured = await readPlan()
				expect(
					configured.steps.find(({ stepId }) => stepId === 'chapter_publish'),
				).toMatchObject({
					stepId: 'chapter_publish',
					pauseAfter: true,
					pauseNote: note,
				})
				const overview = () => callCreator(page, 'crew.overview', { workId })
				await expect
					.poll(async () => (await overview()).controls.requested)
					.toBe(false)
				await page.getByTestId('production-control').click()
				const read = () =>
					callCreator(page, 'production.playerStatus', { workId })
				const chapter = (chapterId: string) =>
					callCreator(page, 'production.playerChapter', { workId, chapterId })
				const readChain = (chapterId: string) =>
					callCreator(page, 'workflow.chapter.chain', { workId, chapterId })
				const checkpoint = async () =>
					(
						await callCreator(page, 'crew.items', { workId, status: 'open' })
					).items.find(
						(item) =>
							item.chapterId === first.chapterId &&
							item.decisionRef?.decisionKind === 'checkpoint',
					)
				await expect.poll(checkpoint, { timeout: 75_000 }).toMatchObject({
					status: 'open',
					decisionRef: { decisionKind: 'checkpoint' },
				})
				expect(
					server.checked.map(({ requirement, tools }) => ({
						requirement,
						tools,
					})),
				).toEqual(checks.map(([, requirement]) => ({ requirement, tools: [] })))
				expect(server.checked[0].text).toContain('你终于来了')
				expect(server.checked[1].text).toContain(checks[0][2])
				expect(
					(await readPlan()).steps.filter(
						({ kind }) => kind === 'custom_check',
					),
				).toMatchObject(
					checks.map(([stepId, requirement, summary]) => ({
						stepId,
						check: { requirement, summary, verdict: 'pass' },
					})),
				)
				const item = await checkpoint()
				if (!item?.decisionRef) throw new Error('未创建首章的真实章末检查点')
				const before = await chapter(first.chapterId)
				expect(before.publication?.publicationId).toBeTruthy()
				expect((await read()).chapters).toMatchObject([
					{ chapterId: first.chapterId, playable: true },
					{ chapterId: second.chapterId, playable: false },
				])
				expect((await readChain(first.chapterId)).steps).toContainEqual(
					expect.objectContaining({
						stepId: 'chapter_publish',
						status: 'waiting',
					}),
				)
				const unopened = await readChain(second.chapterId)
				expect(
					unopened.steps.find(({ stepId }) => stepId === 'chapter_write')
						?.status,
				).toBe('pending')
				const requests = server.requests.length
				const readItem = () =>
					callCreator(page, 'crew.item', { workId, itemId: item.itemId })
				const open = () =>
					page
						.getByTestId('needs')
						.getByRole('button')
						.filter({ hasText: item.reason })
						.click()
				await open()
				const card = page.getByTestId('decision').filter({
					has: page.locator(
						`[data-proposal-id="${item.decisionRef.proposalId}"]`,
					),
				})
				expect(item.decisionRef.target).toMatchObject({
					kind: 'chapter',
					id: first.chapterId,
				})
				await expect(card).toBeVisible()
				await expect(card).toContainText(item.reason)
				await expect(card).toContainText('待确认')
				await shot('47d-chapter-checkpoint', card)
				await page.keyboard.press('Escape')
				await button('打开制作队列').click()
				await expect(page.getByTestId('production-queue-page')).toContainText(
					'待确认',
				)
				await page.getByTestId('open-studio').click()
				await open()
				await expect(card).toBeVisible()
				expect(await checkpoint()).toEqual(item)
				expect(await readChain(second.chapterId)).toEqual(unopened)
				expect(server.requests).toHaveLength(requests)
				expect(server.checked).toHaveLength(2)
				await namedButton(card, '同意').click()
				await expect
					.poll(async () => (await readItem()).status)
					.toBe('resolved')
				await expect(card.getByTestId('receipt')).toBeVisible()
				await expect
					.poll(
						async () =>
							(await read()).chapters.find(
								(row) => row.chapterId === second.chapterId,
							)?.playable,
						{ timeout: 60_000 },
					)
					.toBe(true)
				expect(
					(await chapter(first.chapterId)).publication?.publicationId,
				).toBe(before.publication?.publicationId)
				expect(server.requests.length).toBeGreaterThan(requests)
				await shot('47d-chapter-checkpoint-receipt')
			} finally {
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
