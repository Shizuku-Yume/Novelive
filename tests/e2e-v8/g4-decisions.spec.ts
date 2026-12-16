import type { DecisionRef } from '@novelive/creator/contract'
import { expect, type Page, test } from '@playwright/test'
import { illustrated } from './support/illustrated'
import { draw, picture, pictureServer } from './support/pictures'
import { callCreator } from './support/project'
import { localCrew, onStudio } from './support/studio'

const button = (page: Page, name: string) =>
	page.getByRole('button', { name, exact: true })

async function gate(page: Page, workId: string, kind: string) {
	const read = async () =>
		(
			await callCreator(page, 'crew.items', { workId, status: 'open' })
		).items.find((row) => row.decisionRef?.decisionKind === kind)
	await expect.poll(read, { timeout: 75_000 }).toBeTruthy()
	const item = await read()
	if (!item?.decisionRef) throw new Error('缺少本次决定')
	return { item, ref: item.decisionRef }
}
async function notice(page: Page, ref: DecisionRef) {
	const { workId, proposalId } = ref
	const pending = async () =>
		(await callCreator(page, 'crew.alerts', { workId })).groups[0]?.pending ??
		[]
	await expect
		.poll(async () =>
			(await pending()).some((n) => n.proposalId === proposalId),
		)
		.toBe(true)
	const rows = await pending()
	const index = rows.findIndex((n) => n.proposalId === proposalId)
	const row = rows[index]
	expect(row.itemId).toBe(ref.itemId)
	await button(page, '通知').click()
	await page
		.getByTestId('notice-group')
		.filter({ hasText: row.title })
		.getByTestId('notice-row')
		.nth(index)
		.click()
	await expect
		.poll(
			async () =>
				(await pending()).find((n) => n.alertId === row.alertId)?.readAt,
		)
		.toEqual(expect.any(Number))
	return row
}
async function receipt(page: Page, ref: DecisionRef) {
	const { workId, proposalId, itemId, partId } = ref
	const ids = async () => {
		const { events } = await callCreator(page, 'events.list', {
			scope: 'work',
			scopeId: workId,
			afterSeq: 0,
		})
		return new Set(
			events.flatMap(({ event }) =>
				event.type === 'crew.decisionChanged' &&
				event.payload.resultRoute.proposalId === proposalId
					? [event.payload.decisionId]
					: [],
			),
		)
	}
	await expect.poll(async () => (await ids()).size).toBe(1)
	const [decisionId] = await ids()
	const value = await callCreator(page, 'crew.decision', { workId, decisionId })
	expect(value).toMatchObject({
		workId,
		proposalId,
		itemId,
		partId,
		decision: 'approve',
		resultRoute: { workId, view: 'stage', proposalId, itemId },
	})
	expect(value.writes).toContainEqual(
		expect.objectContaining({ kind: 'gate_part', id: partId }),
	)
	const card = page
		.getByTestId('decision')
		.filter({ has: page.locator('[data-proposal-id="' + proposalId + '"]') })
	await expect(card.getByTestId('receipt')).toContainText(
		'写入 ' +
			value.writes.length +
			' 项，待处理 ' +
			value.remainingItemIds.length +
			' 项',
	)
	await expect(
		card.getByRole('button', { name: '同意', exact: true }),
	).toHaveCount(0)
	await expect(card.getByRole('button', { name: '查看结果' })).toBeVisible()
	return { card, value }
}

test('G4 75 · 目录、插图草稿、画风和两套造型各按自己的条件提交，旧通知不转批下一项', async () => {
	test.setTimeout(360_000)
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			const b = (name: string) => button(page, name)
			page.setDefaultTimeout(15_000)
			const server = await pictureServer(page)
			try {
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'chapter_inspect',
							enabled: false,
							role: 'art_supervisor',
							gate: 'auto',
						},
					],
				})
				await b('开始制作').click()
				const outline = await gate(page, workId, 'outline')
				const shape = () =>
					callCreator(page, 'workflow.outline.get', { workId })
				const base = await shape()
				await notice(page, outline.ref)
				await expect(page.getByTestId('outline')).toContainText(
					base.chapters[0].title,
				)
				await b('改名').click()
				await page.getByLabel('新标题').fill('雾夜里的旧校舍')
				await b('保存').click()
				await expect
					.poll(async () => (await shape()).draft?.renames?.[0])
					.toMatchObject({
						id: base.chapters[0].chapterId,
						kind: 'chapter',
						title: '雾夜里的旧校舍',
					})
				const draft = (await shape()).draft
				await b('返回制作台').click()
				await page.getByTestId('needs').getByText(outline.item.reason).click()
				const panel = page.getByTestId('shell-session')
				const approve = () =>
					panel.getByRole('button', { name: '同意', exact: true }).click()
				await approve()
				const accepted = await receipt(page, outline.ref)
				expect(accepted.value.acceptedSelection).toEqual({
					...draft,
					baseRevisions: base.baseRevisions,
				})
				expect((await shape()).chapters[0].title).toBe('雾夜里的旧校舍')
				await page.keyboard.press('Escape')
				const illustrations = await gate(page, workId, 'screen_illustrations')
				const old = await notice(page, illustrations.ref)
				await expect(page.getByTestId('illustrations')).toBeVisible()
				await expect(page.getByTestId('source-image')).toHaveCount(6)
				await b('取消全选').click()
				await b('全选').click()
				await b('插图 2').click()
				for (let i = 0; i < 3; i++)
					await draw(page, workId, 'main_visual', 'main-visual')
				await b('查看提案').click()
				await expect(panel).toContainText('保留 5 张，排除 1 张')
				await approve()
				const screened = await receipt(page, illustrations.ref)
				const rows = (
					await callCreator(page, 'canvas.get', {
						workId,
						kind: 'illustrations',
					})
				).illustrations
				expect(rows?.map((r) => r.keep)).toEqual([
					true,
					false,
					true,
					true,
					true,
					true,
				])
				expect(rows?.every((r) => r.screenedBy === 'user')).toBe(true)
				expect(screened.value.acceptedSelection).toMatchObject({
					illustrations: rows?.map(({ illustrationId, keep }) => ({
						illustrationId,
						keep,
					})),
				})
				await page.keyboard.press('Escape')
				const style = await gate(page, workId, 'choose_style')
				await notice(page, style.ref)
				await expect(page.getByTestId('visual')).toContainText('画风审阅')
				await expect(page.getByTestId('notice-candidates')).toHaveCount(0)
				await b('候选 2').click()
				await b('查看提案').click()
				await expect(
					panel.getByRole('button', { name: '候选 2' }).locator('..'),
				).toHaveAttribute('data-selected', 'true')
				const checkVisible = async () => {
					await expect(
						panel.getByRole('button', { name: '候选 2' }),
					).toBeInViewport({ ratio: 1 })
					await expect(
						panel.getByRole('button', { name: '同意', exact: true }),
					).toBeInViewport({ ratio: 1 })
				}
				await checkVisible()
				await shot('g4-75-style-card', undefined, checkVisible)
				await callCreator(page, 'crew.stop', { workId })
				await approve()
				const styleResult = await receipt(page, style.ref)
				expect(styleResult.value.acceptedSelection).toEqual({
					assetId: 'main_visual',
					candidateId: style.ref.orderedCandidateIds?.[1],
				})
				const entry = styleResult.value.queue.entries.find(
					(r) => r.workId === workId,
				)
				expect(entry).toMatchObject({ manualStop: true, eligible: false })
				await expect(styleResult.card.getByTestId('receipt')).toContainText(
					'已停止',
				)
				const formal = (
					await callCreator(page, 'bibleAssets.get', {
						workId,
						assetId: 'main_visual',
					})
				).asset
				expect(formal?.currentContent).toBeTruthy()
				expect(styleResult.value.writes).toContainEqual(
					expect.objectContaining({
						kind: 'asset',
						id: 'main_visual',
						contentRef: formal?.currentContent,
					}),
				)
				const resultLink = styleResult.card.getByRole('button', {
					name: '查看结果',
				})
				await expect(resultLink).toBeInViewport({ ratio: 1 })
				await shot(
					'g4-75-receipt',
					undefined,
					async () => await expect(resultLink).toBeInViewport({ ratio: 1 }),
				)
				await styleResult.card.getByRole('button', { name: '查看结果' }).click()
				await expect(panel).toHaveCount(0)
				await expect(page.getByTestId('visual')).toContainText('回看画风')
				await b('返回制作台').click()
				for (const assetId of ['alice/casual/neutral', 'alice/rain/neutral']) {
					await callCreator(page, 'bibleAssets.replaceUpload', {
						workId,
						assetId,
						kind: 'character',
						anchorId: 'alice',
						targetRevision: 0,
						dataBase64: (await picture('awu-standing')).toString('base64'),
					})
					for (let i = 0; i < 2; i++)
						await draw(page, workId, assetId, 'character')
				}
				await b('继续制作').click()
				const first = await gate(page, workId, 'choose_outfit')
				await callCreator(page, 'crew.stop', { workId })
				const parts = async () =>
					(
						await callCreator(page, 'canvas.get', {
							workId,
							kind: 'visual_finalize',
						})
					).requiredParts?.filter((p) => p.kind === 'outfit') ?? []
				const before = await parts()
				expect(before).toHaveLength(2)
				const firstAlert = await notice(page, first.ref)
				await expect(page.getByTestId('visual')).toContainText('主要角色审阅')
				const look = async (ref: DecisionRef) => {
					const part = (await parts()).find(
						(p) => p.proposalId === ref.proposalId,
					)
					if (!part) throw new Error('未找到本次造型提案')
					expect(part.candidates.length).toBe(2)
					await b('查看提案').click()
					const card = panel.getByTestId('decision').filter({
						has: page.locator('[data-proposal-id="' + ref.proposalId + '"]'),
					})
					await card.getByRole('button', { name: '候选 2' }).click()
					await card.getByRole('button', { name: '同意', exact: true }).click()
					const { value } = await receipt(page, ref)
					expect(value.acceptedSelection).toEqual({
						assetId: part.target.id,
						candidateId: part.candidates[1].candidateId,
						styleRef: formal?.currentContent,
					})
					const acted = (await parts()).find((p) => p.partId === part.partId)
					expect(acted?.status).toBe('accepted')
					expect(acted?.adoptedRef).toEqual(
						(
							await callCreator(page, 'bibleAssets.get', {
								workId,
								assetId: part.target.id,
							})
						).asset?.currentContent,
					)
					await page.keyboard.press('Escape')
					return value
				}
				const firstReceipt = await look(first.ref)
				expect(firstReceipt.remainingItemIds).toContain(first.ref.itemId)
				const second = await gate(page, workId, 'choose_outfit')
				expect(second.ref.itemId).toBe(first.ref.itemId)
				expect(second.ref.partId).not.toBe(first.ref.partId)
				const link = async (alert: string) =>
					page.evaluate(
						(hash) => {
							location.hash = hash
						},
						'/work/' + workId + '/crew?alert=' + alert,
					)
				await link(firstAlert.alertId)
				await expect(page.getByTestId('notification-target')).toContainText(
					'已替代',
				)
				await expect(panel).toHaveCount(0)
				await link(old.alertId)
				await expect(page.getByTestId('illustrations')).toContainText(
					'回看插图',
				)
				await expect(b('确认取舍')).toHaveCount(0)
				await expect(b('查看提案')).toHaveCount(0)
				await expect(page.getByTestId('visual')).toHaveCount(0)
				await notice(page, second.ref)
				await expect
					.poll(() => page.evaluate(() => history.state.usr?.review?.partId))
					.toBe(second.ref.partId)
				const current = (await parts()).findIndex(
					(p) => p.partId === second.ref.partId,
				)
				await expect(
					page
						.getByTestId('visual')
						.getByRole('button', { name: /^爱丽丝/ })
						.nth(current),
				).toHaveAttribute('aria-pressed', 'true')
				await look(second.ref)
				expect((await parts()).map((p) => p.status)).toEqual([
					'accepted',
					'accepted',
				])
				await expect
					.poll(
						async () =>
							(
								await callCreator(page, 'crew.item', {
									workId,
									itemId: first.ref.itemId,
								})
							).status,
					)
					.toBe('resolved')
			} finally {
				await server.close()
			}
		},
		illustrated,
		{ libraryHost: true },
	)
})

test('G4 75 · 试玩卡批准当前发布，章节就绪指定章，作品完成回到第一章已读位置', async () => {
	test.setTimeout(280_000)
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot) => {
			page.setDefaultTimeout(15_000)
			const server = await localCrew(page)
			try {
				const plan = await callCreator(page, 'workflow.applyPreset', {
					workId,
					preset: 'full_auto',
				})
				await callCreator(page, 'workflow.update', {
					workId,
					scopeKind: 'work',
					planRevision: plan.planRevision,
					manualChecks: { ...plan.manualChecks, firstChapter: true },
					steps: [
						{
							stepId: 'ch1_playtest',
							role: 'producer',
							enabled: true,
							gate: 'manual',
							pauseAfter: true,
						},
					],
				})
				await button(page, '开始制作').click()
				const play = await gate(page, workId, 'playtest')
				const current = await callCreator(page, 'production.playerChapter', {
					workId,
					chapterId: 'ch0001',
				})
				expect(current.publication?.publicationId).toBeTruthy()
				await notice(page, play.ref)
				const player = page.locator('.nl-player')
				await expect(player).toHaveAttribute('data-chapter-id', 'ch0001')
				await expect(button(page, '确认本章')).toBeVisible()
				await expect(page.locator('.nl-player-text')).toHaveAttribute(
					'data-text-finished',
					'true',
				)
				await page.keyboard.press('PageDown')
				await expect(
					page.locator('.nl-player-text .nl-text-display'),
				).toContainText('你终于来了')
				await expect
					.poll(() =>
						page.evaluate(
							async (id) =>
								(await window.novelive.host.progress?.load(id))?.mainline
									?.chapterId,
							workId,
						),
					)
					.toBe('ch0001')
				await button(page, '菜单').click()
				await button(page, '返回书库').click()
				await page
					.getByRole('button', { name: '雾港夜色', exact: true })
					.first()
					.click()
				await page.getByTestId('open-studio').click()
				// A real in-flight image request keeps the other work in the production slot.
				server.holdNextImages(true)
				await callCreator(page, 'workflow.applyPreset', {
					workId: secondWorkId,
					preset: 'full_auto',
				})
				await callCreator(page, 'crew.start', {
					workId: secondWorkId,
					autoStart: true,
				})
				await server.waitForHeldImage(50_000)
				await page.getByTestId('needs').getByText(play.item.reason).click()
				await page
					.getByTestId('shell-session')
					.getByRole('button', { name: '同意', exact: true })
					.click()
				const approval = await receipt(page, play.ref)
				expect(approval.value.acceptedSelection).toEqual({
					publicationId: current.publication?.publicationId,
				})
				expect(approval.value.queue.activeWorkId).toBe(secondWorkId)
				expect(
					approval.value.queue.entries
						.filter((e) => e.eligible && e.state === 'queued')
						.map((e) => e.workId),
				).toEqual([workId])
				await expect(approval.card.getByTestId('receipt')).toContainText(
					'队列第 1 位',
				)
				await callCreator(page, 'crew.stop', { workId: secondWorkId })
				server.releaseHeldImages()
				await page.keyboard.press('Escape')
				const processed = async () =>
					(await callCreator(page, 'crew.alerts', { workId })).groups[0]
						.processed
				await expect
					.poll(async () => (await processed()).map((n) => n.kind), {
						timeout: 90000,
					})
					.toContain('work_done')
				const rows = await processed()
				const done = rows.find((n) => n.kind === 'work_done')
				const second = rows.find(
					(n) => n.kind === 'chapter_ready' && n.route.chapterId === 'ch0002',
				)
				if (!done || !second) throw new Error('缺少制作完成或第二章发布通知')
				expect(done.route.chapterId).toBeUndefined()
				expect(done.route.publicationRef?.chapterId).toBe('ch0002')
				expect(second.route.publicationRef?.chapterId).toBe('ch0002')
				const state = () => page.evaluate(() => history.state.usr.player)
				await button(page, '通知').click()
				const group = page
					.getByTestId('notice-group')
					.filter({ hasText: done.title })
				await group.locator('summary').click()
				await group
					.getByTestId('notice-row')
					.filter({ hasText: '已发布 · 制作完成' })
					.click()
				await expect(player).toHaveAttribute('data-chapter-id', 'ch0001')
				expect(await state()).toEqual({ workId })
				expect(
					(await processed()).find((n) => n.alertId === done.alertId)?.readAt,
				).toEqual(expect.any(Number))
				expect(
					(await processed()).find((n) => n.alertId === second.alertId)?.readAt,
				).toBeNull()
				await expect(
					page.locator('.nl-player-text .nl-text-display'),
				).toContainText('你终于来了')
				await shot('g4-75-resume')
				await page.evaluate(
					(hash) => {
						location.hash = hash
					},
					'/work/' + workId + '/play?alert=' + second.alertId,
				)
				await expect(player).toHaveAttribute('data-chapter-id', 'ch0002')
				expect(await state()).toEqual({ workId, chapterId: 'ch0002' })
				expect(
					(await processed()).find((n) => n.alertId === second.alertId)?.readAt,
				).toEqual(expect.any(Number))
				expect(server.requests.map((r) => r.roleHint)).toEqual(
					expect.arrayContaining(['painter', 'image', 'writer']),
				)
			} finally {
				server.releaseHeldImages()
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
