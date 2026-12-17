import { expect, test } from '@playwright/test'
import { withLibrary } from './support/library-window'
import { callCreator } from './support/project'

test('F15 · 资料员的子助手权限可在空书库关闭并恢复', async () => {
	await withLibrary(async ({ page }) => {
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await page.getByTestId('nav-role-archivist').click()
		const toggle = page
			.getByTestId('settings-content')
			.getByRole('switch', { name: '委派子助手', exact: true })
		const read = async () =>
			(
				await callCreator(page, 'crew.roleSettings.get', { role: 'archivist' })
			).tools.find((tool) => tool.name === 'crew_delegate')?.enabled
		await expect(toggle).toBeChecked()
		for (const enabled of [false, true]) {
			await toggle.click()
			await page
				.getByTestId('settings')
				.getByRole('button', { name: '保存', exact: true })
				.click()
			await expect.poll(read).toBe(enabled)
			await expect(toggle).toBeChecked({ checked: enabled })
		}
	})
})
