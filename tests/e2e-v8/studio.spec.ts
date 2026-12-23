import { expect, test } from '@playwright/test'
import {
	callCreator,
	createV8Project,
	publishV8Chapter,
} from './support/project'
import { localCrew, onStudio } from './support/studio'

test('C08 / C21 / R608–609 / S31：真实看板、停机、队列与返工回执', async () => {
	test.setTimeout(360000)
	const info = test.info()
	await onStudio(info, async (page, { workId, secondWorkId }, shot) => {
		const ui = page.getByTestId('studio')
		const board = page.getByTestId('chapter-board')
		await expect(
			board.getByRole('button', { name: /旧校舍走廊/ }),
		).toHaveAccessibleName(/^第一章 旧校舍走廊/)
		const panel = page.getByTestId('shell-session')
		const close = async () => {
			await page.keyboard.press('Escape')
			await expect(panel).toHaveCount(0)
		}
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		const queue = async () =>
			(await callCreator(page, 'crew.queue', {})).entries
		const chapters = async () =>
			(await callCreator(page, 'crew.chapters', { workId })).rows
		const stages = await callCreator(page, 'workflow.stage.get', { workId })
		expect(stages.stages.some((s) => s.status === 'current')).toBe(true)
		await expect(
			page.getByRole('navigation', { name: '制作流程' }),
		).toContainText('目录')
		await shot('studio-preflight')
		await button('前往设置').click()
		await expect(panel.getByTestId('member-settings')).toContainText('使用模型')
		await close()
		// S18: the chapter override, not the book's default, drives this chain.
		const secondVolume = (
			await callCreator(page, 'crew.chapters', { workId: secondWorkId })
		).rows
		const ch2 = { workId: secondWorkId, chapterId: secondVolume[1].chapterId }
		const plan = await callCreator(page, 'workflow.get', ch2)
		await callCreator(page, 'workflow.update', {
			workId: secondWorkId,
			scopeKind: 'chapter',
			scopeId: ch2.chapterId,
			planRevision: plan.planRevision,
			steps: [
				{
					stepId: 'chapter_review',
					role: 'reviewer',
					enabled: false,
					gate: 'auto',
				},
			],
		})
		const disabled = await callCreator(page, 'workflow.chapter.chain', ch2)
		expect(
			disabled.steps.find((step) => step.role === 'reviewer')?.status,
		).toBe('disabled')
		const sibling = await callCreator(page, 'workflow.chapter.chain', {
			...ch2,
			chapterId: secondVolume[0].chapterId,
		})
		expect(
			sibling.steps.find((step) => step.role === 'reviewer')?.status,
		).not.toBe('disabled')
		await ui.getByText('第二卷 海港灯影', { exact: true }).first().click()
		await expect(page.getByTestId('shell-current-work')).toContainText(
			'海港灯影',
		)
		await board.getByRole('button', { name: /雨中的提灯/ }).click()
		await expect(page.getByTestId('chapter-chain')).toContainText('已跳过')
		await shot('studio-skip', page.getByText('已跳过', { exact: true }).first())
		await ui.getByText('雾港夜色', { exact: true }).first().click()
		await expect(page.getByTestId('shell-current-work')).toContainText(
			'雾港夜色',
		)
		await button('作品设置').click()
		const requirements = page
			.getByTestId('studio-detail')
			.getByTestId('work-requirements')
		await expect(
			requirements.getByRole('tab', { name: '跟随全局' }),
		).toHaveAttribute('aria-selected', 'true')
		await requirements.getByRole('tab', { name: '本作自定' }).click()
		await page
			.getByTestId('studio-detail')
			.getByRole('textbox')
			.fill('保留雨夜的节奏')
		await button('保存').click()
		await expect
			.poll(
				async () =>
					(await callCreator(page, 'workSettings.get', { workId })).settings
						.requirements,
			)
			.toBe('保留雨夜的节奏')
		await board.getByRole('button', { name: /雨中的提灯/ }).click()
		await button('优先制作').click()
		await button('取消优先').click()
		await expect(button('优先制作')).toBeVisible()
		// Queue-only starts need the same local slots; publishV8Chapter later replaces them.
		const queueServer = await localCrew(page)
		try {
			await callCreator(page, 'crew.start', { workId, autoStart: false })
			await callCreator(page, 'crew.start', {
				workId: secondWorkId,
				autoStart: false,
			})
		} finally {
			await queueServer.close()
		}
		await button('打开制作队列').click()
		const waiting = page.getByTestId('waiting-works')
		const handles = waiting.getByRole('button', { name: '拖动调整顺序' })
		await expect(handles).toHaveCount(2)
		const before = (await queue()).map((entry) => entry.workId)
		await handles.nth(1).press('Alt+ArrowUp')
		await expect
			.poll(async () => (await queue()).map((entry) => entry.workId))
			.toEqual(before.reverse())
		await shot('queue-waiting')
		await callCreator(page, 'crew.stop', { workId: before[0] })
		await expect
			.poll(async () =>
				(await queue()).find((entry) => entry.workId === before[0]),
			)
			.toMatchObject({
				manualStop: true,
				eligible: false,
				resumeRefs: [],
				reason: '已停止',
			})
		await callCreator(page, 'crew.stop', { workId: before[1] })
		await expect
			.poll(async () => (await queue()).every((entry) => entry.manualStop))
			.toBe(true)
		const frozen = await chapters()
		await shot('queue-stopped')
		expect(await chapters()).toEqual(frozen)
		await page.getByTestId('open-studio').click()
		await expect(page.getByTestId('studio-stopped')).toBeVisible()
		await shot('studio-stopped')
		await publishV8Chapter(page, workId)
		const issue = (
			await callCreator(page, 'crew.items', { workId, status: 'open' })
		).items.find((item) => item.failedAttemptId)
		if (!issue?.sessionId || !issue.groupId) throw new Error('缺少真实失败项')
		const issueSessionId = issue.sessionId
		await expect(page.getByTestId('needs')).toContainText(issue.reason)
		await shot('studio')
		await page.getByTestId('needs').getByText(issue.reason).click()
		await expect(panel.getByTestId('timeline')).toContainText(issue.reason)
		await expect
			.poll(
				async () =>
					(
						await callCreator(page, 'session.get', {
							workId,
							sessionId: issueSessionId,
						})
					).session.role,
			)
			.toBe('painter')
		expect(
			await callCreator(page, 'crew.item', { workId, itemId: issue.itemId }),
		).toMatchObject({
			workId,
			groupId: issue.groupId,
			failedAttemptId: issue.failedAttemptId,
			status: 'open',
		})
		await close()
		await board.getByRole('button', { name: /雨中的提灯/ }).click()
		const chain = await callCreator(page, 'workflow.chapter.chain', {
			workId,
			chapterId: 'ch0002',
		})
		const reason = chain.steps.find(
			(step) => step.status === 'failed',
		)?.lastResult
		if (!reason) throw new Error('失败步骤没有可读原因')
		await expect(page.getByTestId('chapter-chain')).toContainText(reason)
		await expect(button('重试本章')).toBeEnabled()
		await expect(button('批量重试')).toBeEnabled()
		await shot('studio-chain', button('重试本章'))
		await button('打开制作队列').click()
		const row = (await queue()).find((entry) => entry.workId === workId)
		if (!row?.reason) throw new Error('制作槽未返回停机原因')
		await expect(page.getByTestId('production-queue-page')).toContainText(
			row.reason,
		)
		await shot('queue')
		await button('去处理').click()
		await callCreator(page, 'crew.stop', { workId })
		await expect(page.getByTestId('studio-stopped')).toBeVisible()
		await board.getByRole('button', { name: /旧校舍走廊/ }).click()
		await button('重做本章').click()
		await button('预览影响').click()
		await expect(page.getByTestId('rework-preview')).toContainText('目标 1 项')
		await button('提交提案').click()
		const proposal = panel
			.getByTestId('decision')
			.filter({ hasText: '重做本章' })
		await expect(proposal).toContainText('待确认')
		const ref = (
			await callCreator(page, 'crew.items', { workId, status: 'open' })
		).items.find(
			(item) => item.decisionRef?.decisionKind === 'execute_batch',
		)?.decisionRef
		if (!ref) throw new Error('返工未生成决定引用')
		await shot('proposal', proposal)
		const stoppedChapters = await chapters()
		await proposal.getByRole('button', { name: '同意执行这批返工' }).click()
		await expect(proposal.getByTestId('receipt')).toContainText(
			'继续制作后执行',
		)
		await shot('proposal-held', proposal.getByTestId('receipt'))
		expect(await chapters()).toEqual(stoppedChapters)
		expect(
			(await queue()).find((entry) => entry.workId === workId),
		).toMatchObject({ manualStop: true, eligible: false, activeTaskIds: [] })
		const history = await callCreator(page, 'events.list', {
			scope: 'work',
			scopeId: workId,
			afterSeq: 0,
		})
		const event = history.events
			.map((row) => row.event)
			.findLast((event) => event.type === 'crew.decisionChanged')
		if (event?.type !== 'crew.decisionChanged')
			throw new Error('未收到决定事件')
		expect(
			await callCreator(page, 'crew.decision', {
				workId,
				decisionId: event.payload.decisionId,
			}),
		).toMatchObject({
			itemId: ref.itemId,
			status: 'held',
			proposalId: ref.proposalId,
		})
		await close()
		// R608: the approved batch is held. Retrying while stopped neither restarts
		// the work nor resets the published chapter; it resumes on continue.
		await board.getByRole('button', { name: /雨中的提灯/ }).click()
		const second = (await chapters())[1]
		await button('批量重试').click()
		await page
			.getByTestId('studio-detail')
			.getByRole('checkbox', { name: /雨中的提灯/ })
			.check()
		await button('重试所选章节').click()
		await expect(page.getByTestId('studio-detail')).toHaveCount(0)
		await button('重试本章').click()
		expect((await chapters())[1]).toMatchObject({
			revision: second.revision,
			published: second.published,
		})
		expect(
			(await queue()).find((row) => row.workId === workId)?.manualStop,
		).toBe(true)
		// R609: hold a real image request, then return the late result after stop.
		const server = await localCrew(page)
		try {
			server.holdNextImages(true)
			await callCreator(page, 'workflow.applyPreset', {
				workId: secondWorkId,
				preset: 'full_auto',
			})
			await ui.getByText('第二卷 海港灯影', { exact: true }).first().click()
			await expect(page.getByTestId('shell-current-work')).toContainText(
				'海港灯影',
			)
			await page.getByTestId('production-control').click()
			await server.waitForHeldImage(50000)
			await button('打开制作队列').click()
			const active = page.getByRole('region', { name: '当前占用制作槽的作品' })
			await expect(active).toContainText('海港灯影')
			await shot('queue-running')
			await active.getByRole('button', { name: '立即停止' }).click()
			await expect
				.poll(async () =>
					(await queue()).find((row) => row.workId === secondWorkId),
				)
				.toMatchObject({ manualStop: true, eligible: false, activeTaskIds: [] })
			const state = await callCreator(page, 'crew.chapters', {
				workId: secondWorkId,
			})
			const requests = server.requests.length
			server.releaseHeldImages()
			await expect(active).toHaveCount(0)
			await shot('queue-interrupted')
			expect(
				await callCreator(page, 'crew.chapters', { workId: secondWorkId }),
			).toEqual(state)
			expect(server.requests.length).toBe(requests)
			// The same two queued titles exercise non-preemptive and preemptive priority.
			const pair = await createV8Project(page, info.outputPath('priority'))
			server.holdNextImages(true)
			for (const id of [pair.workId, pair.secondWorkId]) {
				await callCreator(page, 'workflow.applyPreset', {
					workId: id,
					preset: 'full_auto',
				})
				await callCreator(page, 'crew.start', {
					workId: id,
					autoStart: id === pair.workId,
				})
			}
			await server.waitForHeldImage(50000)
			const slot = async () =>
				(await callCreator(page, 'crew.queue', {})).activeWorkId
			expect(await slot()).toBe(pair.workId)
			const priority = async () =>
				(await queue()).find((e) => e.workId === pair.secondWorkId)?.priority
			const original = await priority()
			if (original === undefined) throw new Error('等待卷未进入制作队列')
			await waiting.getByRole('button', { name: '排到下一位' }).click()
			await expect.poll(priority).toBeGreaterThan(original)
			expect(await slot()).toBe(pair.workId)
			await waiting.getByRole('button', { name: '立即切换' }).click()
			await expect.poll(slot).toBe(pair.secondWorkId)
			await callCreator(page, 'crew.stop', { workId: pair.workId })
			await callCreator(page, 'crew.stop', { workId: pair.secondWorkId })
			expect(await slot()).toBeNull()
		} finally {
			server.releaseHeldImages()
			await server.close()
		}
	})
})
