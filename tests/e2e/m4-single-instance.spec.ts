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
