import { expect, test } from '@playwright/test'
import { illustrated } from './support/illustrated'
import { callCreator } from './support/project'
import { localCrew, onStudio } from './support/studio'

test('F3 原图待核对、用途名称和回看修改均按原图保存', async () => {
	test.setTimeout(180000)
	await onStudio(
		test.info(),
		async (page, { workId }, shot) => {
			const server = await localCrew(page)
			try {
				const button = (name: string) =>
					page.getByRole('button', { name, exact: true })
				const stage = (name: string) =>
					page
						.getByRole('navigation', { name: '制作流程' })
						.getByRole('button', { name, exact: true })
						.click()
				const gate = (name: string) =>
					expect
						.poll(
							async () =>
								(
									await callCreator(page, 'crew.items', {
										workId,
										status: 'open',
									})
								).items.map((i) => i.decisionRef?.decisionKind),
							{ timeout: 40000 },
						)
						.toContain(name)
				const review = page.getByTestId('illustrations')
				const tiles = page.getByTestId('source-image')
				const read = async () =>
					(
						await callCreator(page, 'canvas.get', {
							workId,
							kind: 'illustrations',
						})
					).illustrations
				await button('开始制作').click()
				await gate('outline')
				await stage('目录')
				await button('确认目录').click()
				await gate('screen_illustrations')
				await callCreator(page, 'crew.stop', { workId })
				await stage('插图')
				await expect(tiles).toHaveCount(6)
				await expect(review.getByText(/待核对/)).toHaveCount(6)
				await expect(review).not.toContainText('资料员建议')
				const original = await read()
				expect(original?.map((i) => i.screenedBy)).toEqual(
					Array(6).fill(undefined),
				)
				const category = page.getByLabel('分类', { exact: true })
				const note = page.getByLabel('说明', { exact: true })
				const edit = async (index: number) => {
					await tiles.nth(index).hover()
					await button('分类与说明').nth(index).click()
				}
				for (const [i, [key, label]] of [
					['location', '地点参考'],
					['character', '角色参考'],
					['cg', 'CG 插画'],
					['style', '画风参考'],
					['other', '其他参考'],
				].entries()) {
					await edit(i)
					await category.fill(key)
					await expect(category).toHaveValue(label)
					await note.fill(`核对记录 ${i + 1}`)
					await button('完成').click()
					await expect(review).toContainText(label)
				}
				await button('插图 2').click()
				await page.mouse.move(0, 0)
				await expect(review).not.toContainText(
					/\b(?:character|location|cg|style|other)\b/,
				)
				await shot('f3-illustrations')
				await button('确认取舍').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const accepted = await read()
				expect(accepted?.map((row) => row.illustrationId)).toEqual(
					original?.map((row) => row.illustrationId),
				)
				expect(accepted?.map((row) => row.category)).toEqual([
					'location',
					'character',
					'cg',
					'style',
					'other',
					'未分类',
				])
				expect(accepted?.[1]).toMatchObject({
					keep: false,
					screenedBy: 'user',
					note: '核对记录 2',
				})
				await stage('插图')
				await expect(review).toContainText('回看插图')
				await expect(review).not.toContainText('待核对')
				await edit(1)
				await expect(category).toHaveValue('角色参考')
				await category.fill('港口专用')
				await note.fill('人工复查原图')
				await button('完成').click()
				await button('查看影响').click()
				await expect(button('应用修改')).toBeEnabled()
				await shot('f3-revisit')
				await button('应用修改').click()
				await expect(page.getByTestId('studio')).toBeVisible()
				const after = await read()
				expect(after?.[1]).toMatchObject({
					illustrationId: original?.[1].illustrationId,
					keep: false,
					screenedBy: 'user',
					category: '港口专用',
					note: '人工复查原图',
				})
				expect(after?.filter((_, i) => i !== 1)).toEqual(
					accepted?.filter((_, i) => i !== 1),
				)
			} finally {
				await server.close()
			}
		},
		illustrated,
		{ libraryHost: true },
	)
})
