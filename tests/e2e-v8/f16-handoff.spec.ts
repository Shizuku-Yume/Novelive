import { expect, test } from '@playwright/test'
import { callCreator, publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('F16 真实审稿和监修流转，双向精确打开第一章会话而不是最近章节', async () => {
	test.setTimeout(240000)
	await onStudio(
		test.info(),
		async (page, { workId }, _shot, resize) => {
			await publishV8Chapter(page, workId)
			const { sessions } = await callCreator(page, 'session.list', { workId })
			const first = (role: 'reviewer' | 'writer') => {
				const session = sessions.find(
					(s) => s.role === role && s.anchorId === 'ch0001',
				)
				if (!session) throw new Error(role)
				return session.sessionId
			}
			const writer = first('writer')
			const reviewer = first('reviewer')
			const read = async (sessionId: string) =>
				(
					await callCreator(page, 'session.get', { workId, sessionId })
				).entries.flatMap((e) => (e.handoff ? [e.handoff] : []))
			const reviews = (await read(reviewer)).filter(
				(e) => e.from.sessionId === writer,
			)
			expect(reviews).toHaveLength(1)
			expect(reviews[0]).toMatchObject({
				kind: 'workflow',
				to: { sessionId: reviewer },
				summary: expect.stringContaining('审校'),
			})
			const checks = await Promise.all(
				sessions
					.filter((s) => s.role === 'art_supervisor')
					.map((s) => read(s.sessionId)),
			)
			expect(
				checks
					.flat()
					.some(
						(e) =>
							e.kind === 'workflow' &&
							e.from.role === 'painter' &&
							e.to.role === 'art_supervisor' &&
							sessions.some(
								(s) => s.sessionId === e.from.sessionId && s.role === 'painter',
							),
					),
			).toBe(true)
			const panel = page.getByTestId('shell-session')
			await page
				.getByTestId('chapter-board')
				.getByRole('button', { name: /旧校舍走廊/ })
				.click()
			await page.getByRole('button', { name: '讨论本章' }).click()
			const row = panel
				.getByTestId('session-handoff')
				.filter({ hasText: '审校第 1 章' })
			await expect(row).toHaveCount(1)
			await expect(row).toContainText('流程转交')
			const side = (sessionId: string) =>
				row.locator(`[data-session-id="${sessionId}"]`)
			await side(reviewer).click()
			await expect(panel.getByRole('heading')).toContainText('审稿')
			await expect(row).toHaveCount(1)
			await expect(panel.getByText('审校第 1 章')).toHaveCount(1)
			await side(writer).click()
			await expect(panel.getByRole('heading')).toContainText('编剧')
			for (const [width, height] of [
				[1280, 800],
				[1920, 1080],
			]) {
				await resize(width, height)
				await expect(row).toBeVisible()
				expect(
					await row.evaluate((el) => el.scrollWidth <= el.clientWidth),
				).toBe(true)
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
