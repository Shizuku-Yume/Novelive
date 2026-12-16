import { expect, test } from '@playwright/test'
import { callCreator } from './support/project'
import { namedButton } from './support/render-audit'
import { V8_VIEWPORTS } from './support/shoot'
import { localCrew, onStudio } from './support/studio'

test('W4 / S02–05 · 真实队列在亮暗及动效偏好下以键盘调序，会话覆盖不挤工作区', async () => {
	test.setTimeout(240_000)
	await onStudio(
		test.info(),
		async (page, { workId, secondWorkId }, shot, resize) => {
			page.setDefaultTimeout(12000)
			const server = await localCrew(page)
			try {
				for (const id of [workId, secondWorkId])
					await callCreator(page, 'crew.start', {
						workId: id,
						autoStart: false,
					})
				const read = async () =>
					(await callCreator(page, 'crew.queue', {})).entries.map(
						(item) => item.workId,
					)
				const current = page.getByTestId('studio')
				const heading = page.getByTestId('chapter-board')
				const panel = page.getByTestId('shell-session')
				const waiting = page.getByTestId('waiting-works')
				const handles = waiting.getByRole('button', { name: '拖动调整顺序' })
				const shellFits = () =>
					page
						.locator('html')
						.evaluate((html) => html.scrollWidth <= html.clientWidth)
				for (const mode of ['no-preference', 'reduce'] as const) {
					await page.emulateMedia({ reducedMotion: mode })
					expect(
						await page.evaluate(
							() => matchMedia('(prefers-reduced-motion: reduce)').matches,
						),
					).toBe(mode === 'reduce')
					for (const { width, height } of V8_VIEWPORTS) {
						await resize(width, height)
						await expect(heading).toBeVisible()
						const before = await current.boundingBox()
						if (!before) throw new Error('制作台工作区不可见')
						await page.keyboard.press('Control+j')
						await expect(panel).toBeVisible()
						expect(await current.boundingBox()).toEqual(before)
						expect(await shellFits()).toBe(true)
						await expect(
							panel.getByTestId('session-compose').getByRole('textbox'),
						).toBeVisible()
						await page.keyboard.press('Escape')
						await expect(panel).toHaveCount(0)
						expect(await current.boundingBox()).toEqual(before)
					}
					await namedButton(page, '打开制作队列').click()
					await expect(handles).toHaveCount(2)
					const initial = await read()
					await handles.nth(1).focus()
					await expect(handles.nth(1)).toBeFocused()
					await handles.nth(1).press('Alt+ArrowUp')
					await expect.poll(read).toEqual([...initial].reverse())
					await expect(waiting.getByTestId('queue-work').first()).toContainText(
						initial[1] === workId ? '雾港夜色' : '海港灯影',
					)
					expect(await shellFits()).toBe(true)
					await shot(`47d-queue-${mode}`, handles.first())
					await page.getByTestId('open-studio').click()
					expect(await read()).toEqual([...initial].reverse())
					expect(server.requests).toHaveLength(0)
				}
			} finally {
				await server.close()
			}
		},
		undefined,
		{ libraryHost: true },
	)
})
