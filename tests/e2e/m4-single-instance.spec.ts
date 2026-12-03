import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, expect, test } from '@playwright/test'
import { privateDisplay } from './support/display'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

test('M4 same-profile second instance exits and focuses the hidden original; distinct profiles remain independent', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-single-instance-'))
	const profile = join(root, 'primary')
	// Focus assertions need a display no parallel test's window can take.
	const x = await privateDisplay()
	const env = {
		...process.env,
		DISPLAY: x.display,
		ELECTRON_RENDERER_URL: '',
		NL_REPLAY: 'strict',
	}
	const executablePath = require('electron') as string
	skipOnboarding(profile)
	const first = await electron.launch({
		executablePath,
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env,
	})
	let duplicate: ChildProcess | undefined
	let independent: Awaited<ReturnType<typeof electron.launch>> | undefined
	try {
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪')
		const before = await page.evaluate(() => window.novelive.host.appState())
		await first.evaluate(({ BrowserWindow }) =>
			BrowserWindow.getAllWindows()[0].hide(),
		)
		expect(
			await first.evaluate(({ BrowserWindow }) =>
				BrowserWindow.getAllWindows()[0].isVisible(),
			),
		).toBe(false)
		duplicate = spawn(
			executablePath,
			['apps/desktop', `--user-data-dir=${profile}`],
			{ env, stdio: 'ignore' },
		)
		await expect.poll(() => duplicate?.exitCode).toBe(0)
		await expect
			.poll(() =>
				first.evaluate(({ BrowserWindow }) => {
					const window = BrowserWindow.getAllWindows()[0]
					return {
						visible: window.isVisible(),
						focused: window.isFocused(),
						minimized: window.isMinimized(),
					}
				}),
			)
			.toEqual({ visible: true, focused: true, minimized: false })
		expect(
			await first.evaluate(
				({ BrowserWindow }) => BrowserWindow.getAllWindows().length,
			),
		).toBe(1)
		expect(
			await page.evaluate(() => window.novelive.host.appState()),
		).toMatchObject({ creator: 'ready', generation: before.generation })
		skipOnboarding(join(root, 'independent'))
		independent = await electron.launch({
			executablePath,
			args: ['apps/desktop', `--user-data-dir=${join(root, 'independent')}`],
			env,
		})
		const otherPage = await independent.firstWindow()
		await expect(
			otherPage.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪')
		expect(
			await independent.evaluate(({ app }) => app.getPath('userData')),
		).not.toBe(profile)
	} finally {
		if (duplicate?.exitCode === null) duplicate.kill()
		await independent?.close()
		await first.close()
		await x.close()
		await rm(root, { recursive: true, force: true })
	}
})

test('M4 package open while deep in the app surfaces as an actionable toast, never a hard navigation', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-pkgopen-'))
	const profile = join(root, 'primary')
	// Focus assertions need a display no parallel test's window can take.
	const x = await privateDisplay()
	const env = {
		...process.env,
		DISPLAY: x.display,
		ELECTRON_RENDERER_URL: '',
		NL_REPLAY: 'strict',
	}
	const executablePath = require('electron') as string
	skipOnboarding(profile)
	const first = await electron.launch({
		executablePath,
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env,
	})
	let duplicate: ChildProcess | undefined
	try {
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪')
		// Go somewhere that is NOT the library: the toast must offer navigation
		// instead of dragging the user there.
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await expect(
			page.getByRole('heading', { name: '设置', exact: true }),
		).toBeVisible()
		// A second instance launched with a package path exits after handing
		// the path off; the first instance receives the open.
		const pkg = join(root, 'book.novelive')
		duplicate = spawn(
			executablePath,
			['apps/desktop', `--user-data-dir=${profile}`, pkg],
			{ env, stdio: 'ignore' },
		)
		await expect.poll(() => duplicate?.exitCode).toBe(0)
		const toast = page.getByText('收到待导入的作品包')
		await expect(toast).toBeVisible()
		// Still on settings — nothing hard-navigated.
		await expect(
			page.getByRole('heading', { name: '设置', exact: true }),
		).toBeVisible()
		await page.screenshot({
			path: test.info().outputPath('package-open-toast.png'),
		})
		// Acting on the toast navigates to the library.
		await page.getByRole('button', { name: '前往查看' }).click()
		await expect(
			page.getByRole('heading', { name: '书库', exact: true }),
		).toBeVisible()
	} finally {
		if (duplicate?.exitCode === null) duplicate.kill()
		await first.close()
		await x.close()
		await rm(root, { recursive: true, force: true })
	}
})

test('M4 package open delivered before the renderer mounts still surfaces after a reload', async () => {
	const root = await mkdtemp(join(tmpdir(), 'novelive-pkgopen-early-'))
	const profile = join(root, 'primary')
	const x = await privateDisplay()
	const env = {
		...process.env,
		DISPLAY: x.display,
		ELECTRON_RENDERER_URL: '',
		NL_REPLAY: 'strict',
	}
	const executablePath = require('electron') as string
	skipOnboarding(profile)
	const first = await electron.launch({
		executablePath,
		args: ['apps/desktop', `--user-data-dir=${profile}`],
		env,
	})
	let duplicate: ChildProcess | undefined
	try {
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪')
		await page.getByRole('link', { name: '设置', exact: true }).click()
		await expect(
			page.getByRole('heading', { name: '设置', exact: true }),
		).toBeVisible()
		// Reload straight into the settings hash and hand the open over
		// immediately: the `package.open` event now races the renderer's
		// boot and is usually emitted before any React listener exists.
		// Delivery must not depend on winning that race — the shell pulls
		// the pending state on mount and surfaces the same toast.
		await page.reload()
		const pkg = join(root, 'early.novelive')
		duplicate = spawn(
			executablePath,
			['apps/desktop', `--user-data-dir=${profile}`, pkg],
			{ env, stdio: 'ignore' },
		)
		await expect.poll(() => duplicate?.exitCode).toBe(0)
		await expect(page.getByText('收到待导入的作品包')).toBeVisible()
		// And exactly one toast — the pull and the event must not stack two.
		await expect(page.getByText('收到待导入的作品包')).toHaveCount(1)
	} finally {
		if (duplicate?.exitCode === null) duplicate.kill()
		await first.close()
		await x.close()
		await rm(root, { recursive: true, force: true })
	}
})
