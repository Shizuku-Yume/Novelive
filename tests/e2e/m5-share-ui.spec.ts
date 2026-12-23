import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

test('M5 share surfaces confirm overwrite after adding the package extension', async () => {
	const profile = await mkdtemp(join(tmpdir(), 'novelive-share-picker-'))
	try {
		const stem = join(profile, '作品')
		const destination = `${stem}.novelive`
		await writeFile(destination, 'existing work')
		skipOnboarding(profile)
		const app = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env: { ...process.env, ELECTRON_RENDERER_URL: '', NL_REPLAY: 'strict' },
		})
		try {
			const page = await app.firstWindow()
			await app.evaluate(
				({ dialog }, paths) => {
					let confirms = 0
					dialog.showSaveDialog = async () => ({
						canceled: false,
						filePath: paths.shift() ?? '',
					})
					dialog.showMessageBox = async () => ({
						response: confirms++ === 1 ? 1 : 0,
						checkboxChecked: false,
					})
				},
				[stem, stem, destination, join(profile, '新作品')],
			)
			const pick = () =>
				page.evaluate(() => window.novelive.pickPackageDestination?.('作品'))
			expect(await pick()).toBeNull()
			expect(await pick()).toBe(destination)
			expect(await pick()).toBe(destination)
			expect(await pick()).toBe(join(profile, '新作品.novelive'))
		} finally {
			await app.close()
		}
	} finally {
		await rm(profile, { recursive: true, force: true })
	}
})
