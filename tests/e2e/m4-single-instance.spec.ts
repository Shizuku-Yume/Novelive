import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	type ElectronApplication,
	_electron as electron,
	expect,
	test,
} from '@playwright/test'
import { privateDisplay } from './support/display'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

test('M4 same-profile second instance exits and focuses the hidden original; distinct profiles remain independent', async () => {
	test.setTimeout(60_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-single-instance-'))
	let first: ElectronApplication | undefined
	let x: Awaited<ReturnType<typeof privateDisplay>> | undefined
	let duplicate: ChildProcess | undefined
	let independent: Awaited<ReturnType<typeof electron.launch>> | undefined
	try {
		const profile = join(root, 'primary')
		// Focus assertions need a display no parallel test's window can take.
		x = await privateDisplay()
		const env = {
			...process.env,
			DISPLAY: x.display,
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
		}
		const executablePath = require('electron') as string
		skipOnboarding(profile)
		first = await electron.launch({
			executablePath,
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪', { timeout: 15_000 })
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
		await expect.poll(() => duplicate?.exitCode, { timeout: 15_000 }).toBe(0)
		// Presentation (mapped + not minimized) is unconditional and must hold
		// everywhere: the second instance's only job is to surface the original.
		await expect
			.poll(
				() =>
					first?.evaluate(({ BrowserWindow }) => {
						const window = BrowserWindow.getAllWindows()[0]
						return {
							visible: window.isVisible(),
							minimized: window.isMinimized(),
						}
					}),
				{ timeout: 15_000 },
			)
			.toEqual({ visible: true, minimized: false })
		// Keyboard focus is asserted only where it is a meaningful contract.
		// Bare Xvfb runs no window manager, so no client ever receives input
		// focus there: the X server keeps `focus: PointerRoot` (xdpyinfo),
		// `_NET_ACTIVE_WINDOW` is never set, and even a *successful*
		// `xdotool windowfocus` (XSetInputFocus) leaves focus at PointerRoot —
		// reverted because no WM keeps the window compliant. Verified: the
		// byte-identical `product-polish` baseline fails this exact assertion
		// on the same private Xvfb, so `focused:true` can never hold in this
		// harness — asserting it here tests Xvfb, not the product. Where a WM
		// exists (non-Xvfb CI, real desktops) focus is a genuine requirement
		// and stays strict; the product already issues restore+show+focus on
		// second-instance (apps/desktop/src/main/tray/index.ts).
		// Probe the X server's input-focus target. Bare Xvfb never grants focus
		// to a client: it reports `focus: PointerRoot` (focus follows the
		// pointer, no window holds it). `None` is a *different*, transient state
		// (the focused window was destroyed/unmapped) that a focus-capable server
		// passes through — it does NOT mean focus is impossible, so it must keep
		// the strict assertion. Only `PointerRoot` proves this harness cannot
		// grant focus at all.
		const focusProbe = spawnSync('xdpyinfo', ['-display', x.display], {
			encoding: 'utf8',
		})
		// A probe that cannot answer must fail loudly: silently collapsing to a
		// skip would hide a broken harness and weaken the focus contract.
		if (focusProbe.error)
			throw new Error(
				`xdpyinfo focus probe failed to spawn on ${x.display}: ${focusProbe.error.message}`,
			)
		if (focusProbe.status !== 0)
			throw new Error(
				`xdpyinfo focus probe exited ${focusProbe.status} on ${x.display}: ${(focusProbe.stderr ?? '').trim()}`,
			)
		const focusLine = (focusProbe.stdout ?? '')
			.split('\n')
			.find((line) => line.startsWith('focus:'))
		if (!focusLine)
			throw new Error(
				`xdpyinfo focus probe on ${x.display} reported no focus: line`,
			)
		const focusTarget = focusLine.replace(/^focus:\s*/, '').trim()
		if (focusTarget !== 'PointerRoot')
			await expect
				.poll(
					() =>
						first?.evaluate(({ BrowserWindow }) =>
							BrowserWindow.getAllWindows()[0].isFocused(),
						),
					{ timeout: 15_000 },
				)
				.toBe(true)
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
		).toHaveText('创作端已就绪', { timeout: 15_000 })
		expect(
			await independent.evaluate(({ app }) => app.getPath('userData')),
		).not.toBe(profile)
	} finally {
		if (duplicate?.exitCode === null) duplicate.kill()
		await independent?.close()
		await first?.close()
		await x?.close()
		await rm(root, { recursive: true, force: true })
	}
})

test('M4 package open while deep in the app surfaces as an actionable toast, never a hard navigation', async () => {
	test.setTimeout(60_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-pkgopen-'))
	let first: ElectronApplication | undefined
	let x: Awaited<ReturnType<typeof privateDisplay>> | undefined
	let duplicate: ChildProcess | undefined
	try {
		const profile = join(root, 'primary')
		// Focus assertions need a display no parallel test's window can take.
		x = await privateDisplay()
		const env = {
			...process.env,
			DISPLAY: x.display,
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
		}
		const executablePath = require('electron') as string
		skipOnboarding(profile)
		first = await electron.launch({
			executablePath,
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪', { timeout: 15_000 })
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
		await expect.poll(() => duplicate?.exitCode, { timeout: 15_000 }).toBe(0)
		const toast = page.getByText('收到待导入的作品包')
		await expect(toast).toBeVisible({ timeout: 15_000 })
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
		await first?.close()
		await x?.close()
		await rm(root, { recursive: true, force: true })
	}
})

test('M4 package open delivered before the renderer mounts still surfaces after a reload', async () => {
	test.setTimeout(60_000)
	const root = await mkdtemp(join(tmpdir(), 'novelive-pkgopen-early-'))
	let first: ElectronApplication | undefined
	let x: Awaited<ReturnType<typeof privateDisplay>> | undefined
	let duplicate: ChildProcess | undefined
	try {
		const profile = join(root, 'primary')
		x = await privateDisplay()
		const env = {
			...process.env,
			DISPLAY: x.display,
			ELECTRON_RENDERER_URL: '',
			NL_REPLAY: 'strict',
		}
		const executablePath = require('electron') as string
		skipOnboarding(profile)
		first = await electron.launch({
			executablePath,
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		const page = await first.firstWindow()
		await expect(
			page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
		).toHaveText('创作端已就绪', { timeout: 15_000 })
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
		await expect.poll(() => duplicate?.exitCode, { timeout: 15_000 }).toBe(0)
		await expect(page.getByText('收到待导入的作品包')).toBeVisible({
			timeout: 15_000,
		})
		// And exactly one toast — the pull and the event must not stack two.
		await expect(page.getByText('收到待导入的作品包')).toHaveCount(1)
	} finally {
		if (duplicate?.exitCode === null) duplicate.kill()
		await first?.close()
		await x?.close()
		await rm(root, { recursive: true, force: true })
	}
})
