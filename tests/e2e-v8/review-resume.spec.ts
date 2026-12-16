import { expect, type Page, test } from '@playwright/test'
import { callCreator } from './support/project'
import {
	chat,
	concurrentChat,
	fixB,
	humanLine,
	newerLine,
	noteLine,
	preReviewCheck,
	recoveryProvider,
	redoLine,
	rewrittenLine,
	stoppedReason,
} from './support/review-resume-models'
import { onStudio } from './support/studio'

for (const mode of ['手改', '编剧对话', '仅暂存（对照）'] as const) {
	test('89：审稿等价停机后 ' + mode, async () => {
		await onStudio(
			test.info(),
			async (page, { workId }, shot) => {
				// Pick the second chapter so a link to the editor’s default chapter
				// cannot satisfy the recovery assertions.
				const [first, target] = (
					await callCreator(page, 'crew.chapters', { workId })
				).rows
				const at = { workId, chapterId: target.chapterId }
				const provider = await recoveryProvider(page, target.chapterId)
				const button = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const production = page.getByTestId('production-control')
				const chain = () => callCreator(page, 'workflow.chapter.chain', at)
				const queue = async () => {
					const result = await callCreator(page, 'crew.queue', {})
					return {
						slot: result.slotState,
						work: result.entries.find((e) => e.workId === workId),
					}
				}
				const questions = () =>
					callCreator(page, 'crew.items', { workId, status: 'open' })
				const snapshot = async () =>
					(await callCreator(page, 'editor.snapshot', at)).chapter
				const boardChapter = async () =>
					(await callCreator(page, 'crew.chapters', { workId })).rows[1]
				const panel = page.getByTestId('shell-session')
				const timeline = panel.getByTestId('timeline')
				const script = page.getByTestId('script')
				const dialogue = script.getByRole('textbox', {
					name: '第 2 行',
					exact: true,
				})
				const rows = page.getByTestId('chapter-board')
				const needs = page.getByTestId('needs')
				const closeSession = async () => {
					await page.keyboard.press('Escape')
					await expect(panel).toHaveCount(0)
				}

				try {
					const plan = await callCreator(page, 'workflow.applyPreset', {
						workId,
						preset: 'full_auto',
						batchingMode: 'chapter_by_chapter',
					})
					await callCreator(page, 'workflow.update', {
						workId,
						scopeKind: 'chapter',
						scopeId: target.chapterId,
						planRevision: plan.planRevision,
						steps: [
							{
								stepId: 'chapter_review',
								role: 'reviewer',
								enabled: true,
								gate: 'manual',
							},
							...(mode === '手改'
								? [
										{
											stepId: 'chapter_direct',
											role: 'director' as const,
											enabled: true,
											gate: 'manual' as const,
										},
									]
								: []),
						],
					})
					await callCreator(page, 'workflow.chapter.setPriority', {
						...at,
						expectedRevision: target.revision,
						priority: true,
					})
					await expect(production).toHaveText('开始制作')
					await production.click()
					await expect.poll(queue, { timeout: 85_000 }).toMatchObject({
						slot: 'idle',
						work: { state: 'needs_attention', reason: stoppedReason },
					})
					await expect(page.getByTestId('studio-stopped')).toContainText(
						stoppedReason,
					)
					await expect(production).toHaveText('继续复审')
					const stopRequests = provider.events.length
					expect(
						provider.events.filter((e) => e.role === 'reviewer'),
					).toHaveLength(6)
					expect(
						provider.events.filter((e) => e.role === 'writer'),
					).toMatchObject([
						{ phase: 0, status: 200, sawFix: false },
						{ phase: 1, status: 200, sawFix: true, sawDraft: true },
						{ phase: 2, status: 200, sawFix: true, sawDraft: true },
					])
					const stopped = await chain()
					const stopItem = (await questions()).items.find(
						(item) => item.sourceKind === 'review_recovery',
					)
					expect(stopItem).toMatchObject({
						chapterId: target.chapterId,
						sessionId: stopped.reviewer?.sessionId,
						reason: stoppedReason,
					})
					expect(
						(await questions()).items.filter(
							(item) => item.sourceKind === 'interruption',
						),
					).toHaveLength(0)
					const notice = (
						await callCreator(page, 'crew.alerts', { workId })
					).groups
						.flatMap((group) => group.pending)
						.find((item) => item.itemId === stopItem?.itemId)
					expect(notice).toMatchObject({
						kind: 'attention',
						summary: stoppedReason,
						chapterId: target.chapterId,
						route: {
							role: 'reviewer',
							sessionId: stopped.reviewer?.sessionId,
							chapterId: target.chapterId,
						},
					})
					const original = await snapshot()
					const originalRow = await boardChapter()
					expect(original.scenes[0].nvs).toContain('scene 雨夜钥匙')
					expect(original.scenes[0].nvs).not.toContain(humanLine)

					await button('通知').click()
					const noticeRow = page
						.getByTestId('shell-notifications')
						.getByTestId('notice-row')
						.filter({ hasText: stoppedReason })
					await expect(noticeRow).toContainText(target.title)
					await noticeRow.click()
					await expect(
						rows.getByRole('button', { name: new RegExp(target.title) }),
					).toHaveAttribute('aria-current', 'true')
					await expect(panel.getByRole('heading')).toContainText('审稿')
					const instructions = timeline
						.getByTestId('review-instructions')
						.filter({ hasText: fixB })
					await expect(instructions).toContainText('原文第 1 段')
					await expect(instructions).not.toContainText(
						/p0001|ch0002|未发现问题|（v\d+）/,
					)
					await expect(
						timeline.getByRole('button', { name: '打开本章剧本' }),
					).toHaveCount(1)
					const finalNote = instructions.getByText(/保留结尾的雨声/)
					await instructions
						.getByRole('button', { name: '展开其余 2 项' })
						.click()
					await expect(finalNote).toBeVisible()
					await instructions
						.getByRole('button', { name: '收起修改要求' })
						.click()
					if (mode === '手改')
						await shot('review-resume-requirements', instructions)
					await instructions
						.getByRole('button', { name: '打开本章剧本', exact: true })
						.click()
					await expect(panel).toHaveCount(0)
					await expect(
						script
							.locator(
								`[data-chapter-id="${workId}:${target.chapterId}"][data-active="true"]`,
							)
							.getByRole('button', { name: new RegExp(target.title) }),
					).toHaveAttribute('aria-current', 'true')
					await expect(dialogue).toHaveValue(/你终于来了/)
					expect(
						(
							await callCreator(page, 'editor.snapshot', {
								workId,
								chapterId: first.chapterId,
							})
						).chapter.scenes,
					).toHaveLength(0)

					if (mode === '编剧对话') {
						await button('制作台').click()
						await rows
							.getByRole('button', { name: new RegExp(target.title) })
							.click()
						await page
							.getByTestId('chapter-chain')
							.getByRole('button', { name: '讨论本章' })
							.click()
						await expect(timeline).toContainText(fixB)
						const scene = original.scenes[0]
						const lineId = scene.nvs
							.split('\n')
							.find((line) => line.includes('你终于来了。'))
							?.match(/#([\da-f]{4})$/)?.[1]
						if (!lineId) throw new Error('未找到现稿中的实际台词')
						provider.setChatTarget({
							sceneId: scene.sceneId,
							lineId,
							expectedRevision: originalRow.revision,
						})
						await panel
							.getByTestId('session-compose')
							.getByRole('textbox')
							.fill(chat)
						await panel
							.getByRole('button', { name: '发送', exact: true })
							.click()
						await expect(timeline).toContainText(noteLine, { timeout: 30_000 })
						expect(provider.events.slice(stopRequests)).toMatchObject([
							{ role: 'writer-chat', phase: 0, status: 200 },
							{ role: 'writer-chat', phase: 1, status: 200, sawDraft: true },
							{ role: 'writer-chat', phase: 2, status: 200 },
						])
						await closeSession()
					} else {
						await dialogue.fill(humanLine)
						await expect(
							script.getByText('已暂存', { exact: true }),
						).toBeVisible()
						expect(await snapshot()).toEqual(original)
						if (mode === '手改') {
							await button('应用修改').click()
							await button('确认应用').click()
							await expect
								.poll(async () => (await snapshot()).scenes[0].nvs)
								.toContain(humanLine)
						}
						await button('制作台').click()
					}
					const applied = await snapshot()
					const appliedRow = await boardChapter()
					const beforeResume = provider.events.length
					await expect(production).toHaveText('继续复审')
					await production.click()

					if (mode === '仅暂存（对照）') {
						await expect(
							page
								.getByRole('alert')
								.filter({ hasText: '请先应用实际修改，再继续复审。' }),
						).toBeVisible()
						expect(
							(await callCreator(page, 'crew.resume', { workId })).resumed,
						).toBe(false)
						expect(await snapshot()).toEqual(original)
						expect((await boardChapter()).revision).toBe(originalRow.revision)
						expect(await queue()).toMatchObject({
							slot: 'idle',
							work: { state: 'needs_attention', reason: stoppedReason },
						})
						expect(provider.events).toHaveLength(stopRequests)
					} else {
						expect(applied.scenes[0].nvs).toContain(humanLine)
						expect(appliedRow.revision).toBeGreaterThan(originalRow.revision)
						await expect
							.poll(
								async () =>
									(await chain()).steps.find(
										(step) => step.stepId === 'chapter_review',
									),
								{ timeout: 65_000 },
							)
							.toMatchObject({
								status: 'waiting',
								inputRevision: appliedRow.revision,
							})
						expect(provider.events.slice(beforeResume)).toMatchObject([
							{ role: 'reviewer', phase: 0, status: 200 },
							{
								role: 'reviewer',
								phase: 1,
								status: 200,
								sawHuman: true,
								verdict: 'pass',
							},
							{ role: 'reviewer', phase: 2, status: 200 },
						])
						expect(await snapshot()).toEqual(applied)
						const gate = (await questions()).items.find(
							(item) =>
								item.chapterId === target.chapterId &&
								item.decisionRef?.decisionKind === 'checkpoint',
						)
						if (!gate?.decisionRef) throw new Error('未创建本章实际审核确认卡')
						expect(gate.decisionRef.target).toMatchObject({
							kind: 'chapter',
							id: target.chapterId,
							revision: appliedRow.revision,
						})
						await needs
							.getByRole('button')
							.filter({ hasText: gate.reason })
							.click()
						const card = page.getByTestId('decision').filter({
							has: page.locator(
								`[data-proposal-id="${gate.decisionRef.proposalId}"]`,
							),
						})
						await expect(card).toContainText('待确认')
						await expect(
							card.getByRole('button', { name: '同意', exact: true }),
						).toBeEnabled()
						expect(
							(
								await callCreator(page, 'crew.item', {
									workId,
									itemId: gate.itemId,
								})
							).status,
						).toBe('open')
						expect((await boardChapter()).published).toBe(false)
						if (mode === '手改') {
							await shot('review-resume-approval', card)
							await card
								.getByRole('button', { name: '同意', exact: true })
								.click()
							await expect
								.poll(
									async () =>
										(
											await callCreator(page, 'crew.item', {
												workId,
												itemId: gate.itemId,
											})
										).status,
								)
								.toBe('resolved')
							await closeSession()
							const director = await openCheckpoint(page, at, '舞台分镜')
							const staged = await boardChapter()
							expect(staged.revision).toBeGreaterThan(appliedRow.revision)
							const stagedNvs = (await snapshot()).scenes[0].nvs
							expect(stagedNvs).toContain(humanLine)
							expect(stagedNvs).toContain('@show alice/casual/neutral')
							expect(
								provider.events
									.slice(beforeResume)
									.filter((e) => e.role === 'director'),
							).toMatchObject([
								{ phase: 0, status: 200 },
								{ phase: 1, status: 200, sawHuman: true },
								{ phase: 2, status: 200 },
							])
							expect(
								provider.events
									.slice(beforeResume)
									.filter((e) => e.role === 'writer'),
							).toHaveLength(0)
							await director.card
								.getByRole('button', { name: '同意', exact: true })
								.click()
							await expect
								.poll(
									async () =>
										(
											await callCreator(page, 'crew.item', {
												workId,
												itemId: director.itemId,
											})
										).status,
								)
								.toBe('resolved')
							await closeSession()
							const reentry = await openCheckpoint(page, at, '忠实度审校')
							expect(reentry.revision).toBe(staged.revision)
							expect((await snapshot()).scenes[0].nvs).toContain(humanLine)
							expect(
								provider.events
									.slice(beforeResume)
									.filter((e) => e.role === 'writer'),
							).toHaveLength(0)
							expect(
								provider.events
									.slice(beforeResume)
									.filter((e) => e.role === 'reviewer'),
							).toHaveLength(3)
							expect((await boardChapter()).published).toBe(false)
						}
					}
					expect(provider.errors).toEqual([])
					expect(provider.events.every((event) => event.status === 200)).toBe(
						true,
					)
				} finally {
					await test.info().attach('review-resume-http', {
						body: JSON.stringify(
							{ events: provider.events, errors: provider.errors },
							null,
							2,
						),
						contentType: 'application/json',
					})
					await provider.close()
				}
			},
			undefined,
			{ libraryHost: true },
		)
	})
}

async function openCheckpoint(
	page: Page,
	at: { workId: string; chapterId: string },
	title: string,
) {
	const find = async () =>
		(
			await callCreator(page, 'crew.items', { ...at, status: 'open' })
		).items.find(
			(item) =>
				item.decisionRef?.decisionKind === 'checkpoint' &&
				item.reason.includes(title),
		)
	await expect.poll(find, { timeout: 45_000 }).toBeDefined()
	const item = await find()
	if (!item?.decisionRef) throw new Error('找不到本章待确认事项：' + title)
	await page
		.getByTestId('needs')
		.locator(`[data-proposal-id="${item.decisionRef.proposalId}"]`)
		.and(page.getByRole('button'))
		.filter({ hasText: item.reason })
		.click()
	const card = page.getByTestId('decision').filter({
		has: page.locator(`[data-proposal-id="${item.decisionRef.proposalId}"]`),
	})
	await expect(card).toContainText('待确认')
	return {
		card,
		itemId: item.itemId,
		revision: item.decisionRef.target.revision,
	}
}

for (const exercise of [
	'单章 repair',
	'审稿请求中更新',
	'明确重做',
	'编剧规则',
	'编剧预设',
	'人工编剧门禁',
	'复审前人工编剧确认',
	'复审前自定义检查确认',
	'同会话的复审后人工检查',
	'导演前置人工确认',
] as const) {
	const writerGate = exercise === '复审前人工编剧确认'
	const customGate = exercise === '复审前自定义检查确认'
	const afterReviewCheck = exercise === '同会话的复审后人工检查'
	const directorFirst = exercise === '导演前置人工确认'
	const title =
		(afterReviewCheck || directorFirst
			? '90：'
			: writerGate || customGate
				? '89-gate：'
				: '89-fix：') + exercise
	test(title, async () => {
		await onStudio(
			test.info(),
			async (page, { workId }) => {
				const chapterRows = async () =>
					(await callCreator(page, 'crew.chapters', { workId })).rows
				const [first, target] = await chapterRows()
				const at = { workId, chapterId: target.chapterId }
				const standalone = exercise === '单章 repair'
				const provider = await recoveryProvider(page, at.chapterId, standalone)
				const button = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const production = page.getByTestId('production-control')
				const board = page.getByTestId('chapter-board')
				const panel = page.getByTestId('shell-session')
				const chain = () => callCreator(page, 'workflow.chapter.chain', at)
				const row = async () => (await chapterRows())[1]
				const snapshot = async () =>
					(await callCreator(page, 'editor.snapshot', at)).chapter
				const queue = async () => {
					const qs = await callCreator(page, 'crew.queue', {})
					return {
						active: qs.activeWorkId,
						work: qs.entries.find((e) => e.workId === workId),
					}
				}
				const openItems = () =>
					callCreator(page, 'crew.items', { ...at, status: 'open' })
				const requestWrites = (since: number) =>
					provider.events.slice(since).filter((e) => e.role === 'writer')
				const requestReviews = (since: number) =>
					provider.events.slice(since).filter((e) => e.role === 'reviewer')
				const applyByWriter = async (message: string, text: string) => {
					const before = await row()
					const [scene] = (await snapshot()).scenes
					const lineId = scene.nvs
						.split('\n')
						.find((line) => line.includes('你终于来了。'))
						?.match(/#([\da-f]{4})$/)?.[1]
					const writer = (await chain()).writer
					if (!writer || !lineId) throw new Error('找不到实际编剧会话或台词')
					provider.setChatTarget({
						sceneId: scene.sceneId,
						lineId,
						expectedRevision: before.revision,
						replacement: text,
					})
					const started = await callCreator(page, 'session.send', {
						workId,
						sessionId: writer.sessionId,
						text: message,
					})
					expect(started.mode).toBe('started')
					await expect
						.poll(async () => (await snapshot()).scenes[0].nvs)
						.toContain(text)
					await expect
						.poll(
							async () =>
								(
									await callCreator(page, 'session.get', {
										workId,
										sessionId: writer.sessionId,
									})
								).session.status,
						)
						.toBe('done')
					expect((await row()).revision).toBe(before.revision + 1)
					return before.revision + 1
				}

				try {
					if (exercise === '编剧预设') {
						const original = await callCreator(page, 'writer.presets.save', {
							preset: {
								id: '89-recovery-original',
								name: '89 原编剧预设',
								writerSettings: {
									style: '忠实保留原文。',
									constraints: '',
									replacements: [],
								},
								blocks: [],
							},
						})
						expect(
							await callCreator(page, 'writer.presets.select', {
								workId,
								id: original.id,
							}),
						).toEqual({ id: original.id })
					}
					const base = await callCreator(page, 'workflow.applyPreset', {
						workId,
						preset: 'full_auto',
						batchingMode: 'chapter_by_chapter',
					})
					const plan = await callCreator(page, 'workflow.update', {
						workId,
						scopeKind: 'chapter',
						scopeId: at.chapterId,
						planRevision: base.planRevision,
						steps: [
							{
								stepId: 'chapter_review',
								role: 'reviewer',
								enabled: true,
								gate: 'manual',
							},
						],
					})
					await callCreator(page, 'workflow.chapter.setPriority', {
						...at,
						expectedRevision: target.revision,
						priority: true,
					})
					if (standalone) {
						expect(
							await callCreator(page, 'workflow.chapter.retry', {
								...at,
								startProduction: true,
							}),
						).toMatchObject({ queued: true })
					} else {
						await expect(production).toHaveText('开始制作')
						await production.click()
					}
					await expect.poll(queue, { timeout: 85_000 }).toMatchObject({
						active: null,
						work: { state: 'needs_attention', reason: stoppedReason },
					})
					const recovery = (await openItems()).items.find(
						(item) => item.sourceKind === 'review_recovery',
					)
					if (!recovery) throw new Error('未在真实制作中产生审稿停机事项')
					expect(recovery.blockedIds).toHaveLength(1)
					const item = () =>
						callCreator(page, 'crew.item', {
							workId,
							itemId: recovery.itemId,
						})
					const before = provider.events.length

					if (exercise === '明确重做') {
						await board
							.getByRole('button', { name: new RegExp(target.title) })
							.click()
						await button('重做本章').click()
						await button('预览影响').click()
						await expect(page.getByTestId('rework-preview')).toContainText(
							'目标 1 项',
						)
						await button('提交提案').click()
						const proposal = panel
							.getByTestId('decision')
							.filter({ hasText: '重做本章' })
						await expect(proposal).toContainText('待确认')
						expect(requestWrites(before)).toHaveLength(0)
						const batchRef = (
							await callCreator(page, 'crew.items', {
								workId,
								status: 'open',
							})
						).items.find(
							(entry) => entry.decisionRef?.decisionKind === 'execute_batch',
						)
						if (!batchRef) throw new Error('没有真实返工提案')
						await proposal
							.getByRole('button', { name: '同意执行这批返工' })
							.click()
						expect(
							(await callCreator(page, 'crew.resume', { workId })).resumed,
						).toBe(true)
						await expect
							.poll(async () => (await snapshot()).scenes[0].nvs, {
								timeout: 45_000,
							})
							.toContain(redoLine)
						await expect.poll(queue).toMatchObject({ active: null })
						expect(requestWrites(before)).toMatchObject([
							{ phase: 3, status: 200, sawFix: false },
						])
						expect(requestReviews(before)).toHaveLength(0)
						expect(await item()).toMatchObject({
							status: 'open',
							blockedIds: recovery.blockedIds,
						})
						return
					}

					const appliedRevision = await applyByWriter(chat, humanLine)
					const beforeReview = provider.events.length
					if (afterReviewCheck || directorFirst) {
						const director = {
							stepId: 'chapter_direct',
							role: 'director',
							enabled: true,
							gate: 'manual',
						} as const
						const reviewer = {
							stepId: 'chapter_review',
							role: 'reviewer',
							enabled: true,
							gate: 'manual',
						} as const
						const check = {
							stepId: 'check-after-review',
							kind: 'custom_check',
							role: 'reviewer',
							enabled: true,
							gate: 'manual',
							requirement: preReviewCheck,
						} as const
						const steps = afterReviewCheck
							? [reviewer, check, director]
							: [director, reviewer]
						const currentPlan = await callCreator(page, 'workflow.update', {
							workId,
							scopeKind: 'chapter',
							scopeId: at.chapterId,
							planRevision: plan.planRevision,
							steps,
						})
						expect(
							currentPlan.steps
								.filter((step) => steps.some((s) => s.stepId === step.stepId))
								.map((step) => step.stepId),
						).toEqual(steps.map((step) => step.stepId))
						const approve = async (
							gate: Awaited<ReturnType<typeof openCheckpoint>>,
						) => {
							await gate.card
								.getByRole('button', { name: '同意', exact: true })
								.click()
							await expect
								.poll(
									async () =>
										(
											await callCreator(page, 'crew.item', {
												workId,
												itemId: gate.itemId,
											})
										).status,
								)
								.toBe('resolved')
							await page.keyboard.press('Escape')
							await expect(panel).toHaveCount(0)
						}
						const expectedTurn = (role: 'reviewer' | 'director') => [
							{ role, phase: 0, status: 200 },
							{ role, phase: 1, status: 200, sawHuman: true },
							{ role, phase: 2, status: 200 },
						]
						await production.click()
						const firstGate = await openCheckpoint(
							page,
							at,
							directorFirst ? '舞台分镜' : '忠实度审校',
						)
						expect(provider.events.slice(beforeReview)).toMatchObject(
							expectedTurn(directorFirst ? 'director' : 'reviewer'),
						)
						if (directorFirst) {
							expect(firstGate.revision).toBe(appliedRevision + 1)
							const staged = (await snapshot()).scenes[0].nvs
							expect(staged).toContain(humanLine)
							expect(staged).toContain('@show alice/casual/neutral')
							expect(requestReviews(beforeReview)).toHaveLength(0)
						} else {
							expect(firstGate.revision).toBe(appliedRevision)
							expect(requestReviews(beforeReview)).toHaveLength(3)
							await approve(firstGate)
						}
						const gate = afterReviewCheck
							? await openCheckpoint(page, at, '制作步骤')
							: firstGate
						if (afterReviewCheck) {
							const current = await chain()
							const reviewerSession = current.reviewer?.sessionId
							expect(reviewerSession).toBeTruthy()
							expect(
								current.steps.find((s) => s.stepId === check.stepId),
							).toMatchObject({ status: 'waiting', sessionId: reviewerSession })
							expect(
								provider.events
									.slice(beforeReview)
									.filter((e) => e.role === 'pre-review-check'),
							).toEqual([
								{ role: 'pre-review-check', sawHuman: true, status: 200 },
							])
						}
						const beforeApproval = provider.events.length
						const pending = await item()
						await approve(gate)
						const endStep = afterReviewCheck ? director.stepId : reviewer.stepId
						await expect
							.poll(
								async () => {
									const current = await chain()
									const qs = await queue()
									return (
										qs.active === null &&
										(current.steps.find((step) => step.stepId === endStep)
											?.status === 'waiting' ||
											requestWrites(beforeApproval).length > 0 ||
											qs.work?.state === 'needs_attention')
									)
								},
								{ timeout: 45_000 },
							)
							.toBe(true)
						const final = (await snapshot()).scenes[0].nvs
						const completed = await item()
						const requests = provider.events.slice(beforeApproval)
						await test.info().attach('review-continuity', {
							body: JSON.stringify({
								appliedRevision,
								gateRevision: gate.revision,
								chapterRevision: (await row()).revision,
								hasAppliedLine: final.includes(humanLine),
								hasDirectorAction: final.includes('@show alice/casual/neutral'),
								pending: pending.status,
								completed: completed.status,
								ownerTransferred:
									JSON.stringify(pending.blockedIds) !==
									JSON.stringify(recovery.blockedIds),
								steps: (await chain()).steps.map(
									({ stepId, status, inputRevision }) => ({
										stepId,
										status,
										inputRevision,
									}),
								),
								requests,
							}),
							contentType: 'application/json',
						})
						expect({
							writer: requestWrites(beforeApproval).length,
							hasAppliedLine: final.includes(humanLine),
						}).toEqual({ writer: 0, hasAppliedLine: true })
						const next = await openCheckpoint(
							page,
							at,
							afterReviewCheck ? '舞台分镜' : '忠实度审校',
						)
						expect(next.revision).toBe(appliedRevision + 1)
						expect(final).toContain('@show alice/casual/neutral')
						expect((await row()).published).toBe(false)
						expect(requests).toMatchObject(
							expectedTurn(afterReviewCheck ? 'director' : 'reviewer'),
						)
						expect(completed).toMatchObject({
							status: 'resolved',
							resultRoute: {
								resultRef: {
									revision: directorFirst
										? appliedRevision + 1
										: appliedRevision,
								},
							},
						})
						if (directorFirst)
							expect(pending.blockedIds).not.toEqual(recovery.blockedIds)
						return
					}
					if (writerGate || customGate) {
						await callCreator(page, 'workflow.update', {
							workId,
							scopeKind: 'chapter',
							scopeId: at.chapterId,
							planRevision: plan.planRevision,
							steps: [
								{
									stepId: 'chapter_write',
									role: 'writer',
									enabled: true,
									gate: writerGate ? 'manual' : 'auto',
								},
								...(customGate
									? [
											{
												stepId: 'check-before-review',
												kind: 'custom_check' as const,
												role: 'reviewer' as const,
												enabled: true,
												gate: 'manual' as const,
												requirement: preReviewCheck,
											},
										]
									: []),
								{
									stepId: 'chapter_review',
									role: 'reviewer',
									enabled: true,
									gate: 'manual',
								},
							],
						})
						const applied = (await snapshot()).scenes[0].nvs
						await production.click()
						await expect.poll(queue).toMatchObject({
							active: null,
							work: {
								state: 'waiting_confirm',
								reason: expect.stringContaining(
									writerGate ? '剧本撰写' : '制作步骤',
								),
							},
						})
						const gate = await openCheckpoint(
							page,
							at,
							writerGate ? '剧本撰写' : '制作步骤',
						)
						expect(gate.revision).toBe(appliedRevision)
						expect((await item()).blockedIds).not.toEqual(recovery.blockedIds)
						expect(await item()).toMatchObject({
							status: 'in_progress',
							resultRoute: { resultRef: { revision: appliedRevision } },
						})
						const checks = () =>
							provider.events
								.slice(beforeReview)
								.filter((e) => e.role === 'pre-review-check')
						expect(checks()).toEqual(
							customGate
								? [{ role: 'pre-review-check', sawHuman: true, status: 200 }]
								: [],
						)
						expect(requestWrites(beforeReview)).toHaveLength(0)
						expect(requestReviews(beforeReview)).toHaveLength(0)
						expect((await snapshot()).scenes[0].nvs).toBe(applied)
						// 定章继续能识别现有复审，但不能越过仍未批准的门禁。
						expect((await callCreator(page, 'crew.resume', at)).resumed).toBe(
							true,
						)
						await expect.poll(queue).toMatchObject({
							active: null,
							work: { state: 'waiting_confirm' },
						})
						expect(requestReviews(beforeReview)).toHaveLength(0)
						await gate.card
							.getByRole('button', { name: '同意', exact: true })
							.click()
						await expect
							.poll(
								async () =>
									(
										await callCreator(page, 'crew.item', {
											workId,
											itemId: gate.itemId,
										})
									).status,
							)
							.toBe('resolved')
						await page.keyboard.press('Escape')
						await expect(panel).toHaveCount(0)
						const review = await openCheckpoint(page, at, '忠实度审校')
						expect(review.revision).toBe(appliedRevision)
						expect(await item()).toMatchObject({
							status: 'resolved',
							resultRoute: { resultRef: { revision: appliedRevision } },
						})
						expect((await snapshot()).scenes[0].nvs).toBe(applied)
						expect((await row()).published).toBe(false)
						expect(requestWrites(beforeReview)).toHaveLength(0)
						expect(requestReviews(beforeReview)).toMatchObject([
							{ phase: 0, status: 200 },
							{ phase: 1, status: 200, sawHuman: true, verdict: 'pass' },
							{ phase: 2, status: 200 },
						])
						expect(checks()).toHaveLength(customGate ? 1 : 0)
						return
					}
					if (exercise === '审稿请求中更新') {
						const hold = provider.holdNextReviewAfterRead()
						try {
							await production.click()
							expect(await hold.reached).toMatchObject({
								sawHuman: true,
								sawNewer: false,
								verdict: 'pass',
							})
							const concurrentRevision = await applyByWriter(
								concurrentChat,
								newerLine,
							)
							expect(concurrentRevision).toBe(appliedRevision + 1)
							expect(requestReviews(beforeReview)).toHaveLength(1)
							hold.release()
							await expect.poll(queue, { timeout: 45_000 }).toMatchObject({
								active: null,
								work: {
									state: 'needs_attention',
									reason: '本章剧本已变化，请核对现稿后再继续复审。',
								},
							})
							expect(
								(await openItems()).items.filter(
									(x) => x.decisionRef?.decisionKind === 'checkpoint',
								),
							).toHaveLength(0)
							expect((await snapshot()).scenes[0].nvs).toContain(newerLine)
							expect(requestWrites(beforeReview)).toHaveLength(0)
							expect(await item()).toMatchObject({
								status: 'in_progress',
								resultRoute: { resultRef: { revision: appliedRevision } },
							})
							expect((await row()).published).toBe(false)
							const afterConflict = provider.events.length
							expect((await callCreator(page, 'crew.resume', at)).resumed).toBe(
								true,
							)
							expect(
								(await openCheckpoint(page, at, '忠实度审校')).revision,
							).toBe(concurrentRevision)
							expect(requestReviews(afterConflict)).toMatchObject([
								{ phase: 0, status: 200 },
								{ phase: 1, status: 200, sawNewer: true, verdict: 'pass' },
								{ phase: 2, status: 200 },
							])
							expect(requestWrites(afterConflict)).toHaveLength(0)
						} finally {
							hold.release()
						}
						return
					}

					if (standalone) {
						const interrupted = (await queue()).work?.resumeRefs.find(
							(r) => r.chapterId === at.chapterId,
						)
						if (!interrupted) throw new Error('单章修复缺少真实中断执行')
						expect((await callCreator(page, 'crew.resume', at)).resumed).toBe(
							true,
						)
						expect(
							(await openCheckpoint(page, at, '忠实度审校')).revision,
						).toBe(appliedRevision)
						expect(await item()).toMatchObject({
							status: 'resolved',
							blockedIds: recovery.blockedIds,
							resultRoute: { resultRef: { revision: appliedRevision } },
						})
						expect(
							(await queue()).work?.resumeRefs.some(
								(r) => r.executionId === interrupted.executionId,
							),
						).toBe(false)
						expect(
							(
								await callCreator(page, 'editor.snapshot', {
									workId,
									chapterId: first.chapterId,
								})
							).chapter.scenes,
						).toHaveLength(0)
						expect(requestWrites(beforeReview)).toHaveLength(0)
						expect(requestReviews(beforeReview)).toMatchObject([
							{ phase: 0, status: 200 },
							{ phase: 1, status: 200, sawHuman: true, verdict: 'pass' },
							{ phase: 2, status: 200 },
						])
						return
					}

					await production.click()
					const review = await openCheckpoint(page, at, '忠实度审校')
					expect(review.revision).toBe(appliedRevision)
					if (exercise === '编剧规则') {
						const saved = await callCreator(page, 'crew.rules.add', {
							workId,
							scopeChapterId: at.chapterId,
							role: 'writer',
							text: '新增写作规则：开场只交代钥匙与地图。',
						})
						expect(saved.rule.text).toContain('钥匙与地图')
					} else if (exercise === '编剧预设') {
						const catalog = await callCreator(page, 'writer.presets.list', {
							workId,
						})
						const current = catalog.presets.find(
							(preset) => preset.id === catalog.selectedId,
						)
						if (!current) throw new Error('没有真实已选编剧预设')
						const copy = await callCreator(page, 'writer.presets.copy', {
							id: current.id,
							name: '返工新编剧预设',
						})
						await callCreator(page, 'writer.presets.save', {
							preset: {
								...copy,
								writerSettings: {
									...copy.writerSettings,
									constraints: '新增预设约束：开场交代地图。',
								},
							},
						})
						expect(
							await callCreator(page, 'writer.presets.select', {
								workId,
								id: copy.id,
							}),
						).toEqual({ id: copy.id })
					} else {
						await callCreator(page, 'workflow.update', {
							workId,
							scopeKind: 'chapter',
							scopeId: at.chapterId,
							planRevision: plan.planRevision,
							steps: [
								{
									stepId: 'chapter_write',
									role: 'writer',
									enabled: true,
									gate: 'manual',
								},
								{
									stepId: 'chapter_review',
									role: 'reviewer',
									enabled: true,
									gate: 'manual',
								},
							],
						})
					}
					const beforeConfirm = provider.events.length
					await review.card
						.getByRole('button', { name: '同意', exact: true })
						.click()
					await expect
						.poll(
							async () =>
								(
									await callCreator(page, 'crew.item', {
										workId,
										itemId: review.itemId,
									})
								).status,
						)
						.toBe('resolved')
					await page.keyboard.press('Escape')
					await expect(panel).toHaveCount(0)
					await expect
						.poll(async () => (await snapshot()).scenes[0].nvs, {
							timeout: 45_000,
						})
						.toContain(rewrittenLine)
					const current = await row()
					expect(current.revision).toBeGreaterThan(appliedRevision)
					const next = await openCheckpoint(
						page,
						at,
						exercise === '人工编剧门禁' ? '剧本撰写' : '忠实度审校',
					)
					expect(next.revision).toBe(current.revision)
					expect(requestWrites(beforeConfirm)).toMatchObject([
						{ phase: 3, status: 200, sawFix: false },
					])
					expect(requestReviews(beforeConfirm)).toHaveLength(
						exercise === '人工编剧门禁' ? 0 : 3,
					)
					expect((await row()).published).toBe(false)
				} finally {
					await test.info().attach('review-resume-fix-http', {
						body: JSON.stringify(
							{ events: provider.events, errors: provider.errors },
							null,
							2,
						),
						contentType: 'application/json',
					})
					await provider.close()
					expect(provider.errors).toEqual([])
				}
			},
			undefined,
			{ libraryHost: true },
		)
	})
}
