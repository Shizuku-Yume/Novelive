import type { DecisionRef } from '@novelive/creator/contract'
import { expect, test } from '@playwright/test'
import { illustrated } from './support/illustrated'
import { draw, picture, pictureServer } from './support/pictures'
import { callCreator } from './support/project'
import { namedButton } from './support/render-audit'
import { onStudio } from './support/studio'

test('W4 / S26 S28 · 切到另一造型、退回制作台跨页发送，仍只批准起草时的原提案', async () => {
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			page.setDefaultTimeout(12000)
			const server = await pictureServer(page)
			try {
				const button = (name: string) => namedButton(page, name)
				const stage = (name: string) =>
					namedButton(
						page.getByRole('navigation', { name: '制作流程' }),
						name,
					).click()
				const items = async () =>
					(await callCreator(page, 'crew.items', { workId, status: 'open' }))
						.items
				async function pending(kind: DecisionRef['decisionKind']) {
					const read = async () =>
						(await items()).find(
							(item) => item.decisionRef?.decisionKind === kind,
						)
					await expect.poll(read, { timeout: 45_000 }).toBeTruthy()
					const item = await read()
					if (!item?.decisionRef || !item.sessionId)
						throw new Error('缺少真实提案或原会话')
					return { item, ref: item.decisionRef, sessionId: item.sessionId }
				}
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
				await button('开始制作').click()
				await pending('outline')
				await stage('目录')
				await button('确认目录').click()
				await pending('screen_illustrations')
				await stage('插图')
				await expect(button('确认取舍')).toBeEnabled()
				for (let i = 0; i < 2; i++)
					await draw(page, workId, 'main_visual', 'main-visual')
				await button('确认取舍').click()
				await pending('choose_style')
				await stage('画风')
				await callCreator(page, 'crew.stop', { workId })
				await button('确认画风').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const portrait = (await picture('awu-standing')).toString('base64')
				for (const assetId of ['alice/casual/neutral', 'alice/rain/neutral']) {
					await callCreator(page, 'bibleAssets.replaceUpload', {
						workId,
						assetId,
						kind: 'character',
						anchorId: 'alice',
						targetRevision: 0,
						dataBase64: portrait,
					})
					await draw(page, workId, assetId, 'character')
				}
				await button('继续制作').click()
				const original = await pending('choose_outfit')
				await callCreator(page, 'crew.stop', { workId })
				await stage('主要角色')
				const visual = page.getByTestId('visual')
				const looks = visual.getByRole('button', { name: /^爱丽丝/ })
				await expect(looks).toHaveCount(2)
				const parts = async () =>
					(
						await callCreator(page, 'canvas.get', {
							workId,
							kind: 'visual_finalize',
						})
					).requiredParts?.filter(({ kind }) => kind === 'outfit')
				const before = await parts()
				expect(before).toHaveLength(2)
				expect(before?.map(({ status }) => status)).toEqual(['ready', 'ready'])
				const other = before?.find(
					(part) => part.partId !== original.ref.partId,
				)
				if (!other) throw new Error('缺少可切换的第二造型')
				const ownsOriginal =
					(await looks.first().getAttribute('aria-pressed')) === 'true'
				await button('查看提案').click()
				const panel = page.getByTestId('shell-session')
				const originalCard = panel.getByTestId('decision').filter({
					has: page.locator(`[data-proposal-id="${original.ref.proposalId}"]`),
				})
				await expect(originalCard).toBeVisible()
				const compose = panel.getByTestId('session-compose')
				const field = compose.getByRole('textbox')
				const draft = () =>
					callCreator(page, 'crew.draft.get', {
						workId,
						kind: 'session',
						ownerId: original.sessionId,
						baseRevision: 0,
					})
				await field.fill('选第一张')
				await expect
					.poll(async () => (await draft()).draft?.content.decisionRef)
					.toEqual(original.ref)
				await page.keyboard.press('Escape')
				await expect(panel).toHaveCount(0)
				const another = looks.nth(ownsOriginal ? 1 : 0)
				await another.click()
				await expect(another).toHaveAttribute('aria-pressed', 'true')
				expect((await draft()).draft?.content.decisionRef).toEqual(original.ref)
				await button('返回制作台').click()
				await button('打开制作队列').click()
				await expect(page.getByTestId('production-queue-page')).toBeVisible()
				await page.getByTestId('open-studio').click()
				await page.keyboard.press('Control+j')
				await expect(field).toHaveValue('选第一张')
				await expect(compose).toContainText('当前决定')
				expect((await draft()).draft?.content.decisionRef).toEqual(original.ref)
				await shot('47d-original-outfit-draft', field)
				await namedButton(compose, '发送').click()
				const confirmation = async () =>
					(await parts())?.find((part) => part.partId === original.ref.partId)
				await expect
					.poll(async () => (await confirmation())?.status)
					.toBe('accepted')
				const firstChoice = await confirmation()
				expect(firstChoice?.adoptedRef).toEqual(
					(
						await callCreator(page, 'bibleAssets.get', {
							workId,
							assetId: original.ref.target.id,
						})
					).asset?.currentContent,
				)
				const remaining = await pending('choose_outfit')
				expect(remaining.ref).toMatchObject({
					partId: other.partId,
					target: other.target,
				})
				expect(remaining.ref.proposalId).not.toBe(original.ref.proposalId)
				const history = (
					await callCreator(page, 'events.list', {
						scope: 'work',
						scopeId: workId,
						afterSeq: 0,
					})
				).events
				const considered = history
					.flatMap(({ event }) =>
						event.type === 'crew.decisionChanged'
							? [event.payload.resultRoute.proposalId]
							: [],
					)
					.filter(
						(id) =>
							id === original.ref.proposalId || id === remaining.ref.proposalId,
					)
				expect(considered).toEqual([original.ref.proposalId])
				expect(
					(await callCreator(page, 'crew.queue', {})).entries.find(
						(row) => row.workId === workId,
					)?.manualStop,
				).toBe(true)
				await shot('47d-original-outfit-receipt')
			} finally {
				await server.close()
			}
		},
		illustrated,
		{ libraryHost: true },
	)
})
