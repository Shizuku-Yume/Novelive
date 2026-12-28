import { expect, test } from '@playwright/test'
import { publishV8Chapter } from './support/project'
import { onStudio } from './support/studio'

test('W6：反向选段、连续扩选和键盘选段保留锚点，重播不改选段', async () => {
	test.setTimeout(180000)
	await onStudio(test.info(), async (page, { workId }) => {
		await publishV8Chapter(page, workId)
		const button = (name: string) =>
			page.getByRole('button', { name, exact: true })
		await button('剧本').click()
		const rows = page.getByTestId('script-line')
		const line = (n: number) =>
			rows.nth(n - 1).locator('textarea[data-script-body]')
		await line(2).fill(
			'雨落在窗前。\n她转过头。\n门开了。\n风停了。\n天亮了。\n请进。\n她放下了灯。\n有人敲门。\n再见。',
		)
		await expect(line(5)).toHaveValue('风停了。')
		await button('预览编辑').click()
		await expect(page.getByTestId('direction-inspector')).toBeVisible()
		const range = async (...numbers: number[]) => {
			await expect
				.poll(() =>
					rows.evaluateAll((list) =>
						list.flatMap((row, i) =>
							row.hasAttribute('data-direction') ? [i + 1] : [],
						),
					),
				)
				.toEqual(numbers)
			if (numbers.length)
				await expect(rows.nth(numbers[0] - 1)).toBeInViewport({ ratio: 0.99 })
		}
		await range()
		await line(4).click()
		await range(4)
		await line(2).click({ modifiers: ['Shift'] })
		await range(2, 3, 4)
		await line(3).click({ modifiers: ['Shift'] })
		await range(3, 4)
		await line(5).click({ modifiers: ['Shift'] })
		await range(4, 5)
		await button('选择第 4 行').press('Enter')
		await button('选择第 2 行').press('Shift+Enter')
		await range(2, 3, 4)
		await button('调整选段演出').click()
		await button('从这句播放').click()
		await expect(button('停止播放')).toBeVisible()
		await range(2, 3, 4)
		const stage = page.getByTestId('draft-stage')
		for (let i = 2; i < 9; i++) {
			await expect(rows.nth(i - 1)).toHaveAttribute('data-playing', 'true')
			await expect(stage.locator('.nl-player-text')).toHaveAttribute(
				'data-text-finished',
				'true',
			)
			await stage.click()
		}
		await expect(rows.nth(8)).toHaveAttribute('data-playing', 'true')
		await expect(rows.nth(1)).not.toBeInViewport()
		await button('停止播放').click()
		await range(2, 3, 4)
		await page.keyboard.press('Escape')
		await expect(page.getByTestId('draft-stage')).toHaveCount(0)
		await button('预览编辑').click()
		await range()
		await button('选择第 2 行').click()
		await button('选择第 3 行').click()
		await range(2, 3)
		await rows.nth(1).hover()
		await rows.nth(1).getByRole('button', { name: '在下方插入' }).click()
		await page
			.getByTestId('line-menu')
			.getByRole('button', { name: '停顿' })
			.click()
		await expect(line(4)).toHaveValue('她转过头。')
		await expect(button('调整选段演出')).toBeDisabled()
		await range()
		await button('选择第 3 行').click()
		await range(2, 3, 4)
		await line(1).press('ControlOrMeta+d')
		await range(3, 4, 5)
	})
})
