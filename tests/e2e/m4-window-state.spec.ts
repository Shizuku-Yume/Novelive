import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron, expect, test } from '@playwright/test'
import { privateDisplay } from './support/display'
import { skipOnboarding } from './support/profile'

const require = createRequire(
	new URL('../../apps/desktop/package.json', import.meta.url),
)

test('M4 window bounds persist across launches and validate against the display', async () => {
	test.setTimeout(60_000)
	const profile = mkdtempSync(join(tmpdir(), 'novelive-windowstate-'))
	let x: Awaited<ReturnType<typeof privateDisplay>> | undefined
	try {
		// Window-manager geometry is only meaningful on a display big enough to
		// hold the window; xvfb-run's default 640x480 screen clamps everything.
		x = await privateDisplay()
		const env = { ...process.env, NL_REPLAY: 'strict', DISPLAY: x.display }
		skipOnboarding(profile)
		const first = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		await first.firstWindow()
		// Resize + move the window to a distinctive spot. The placement write
		// is debounced in the app, and a freshly mapped frameless window's X11
		// geometry settles asynchronously — under parallel load the initial
		// map can carry pre-resize geometry for a while, every intermediate
		// resize/move event re-scheduling the debounce. A persist fired before
		// settle-out would rewrite the file with the intermediate size, so the
		// file check alone can pass transiently on a wrong value (or the live
		// geometry never reaches 700x500 before the write). Wait until the
		// live geometry matches what was requested, then let the debounce
		// fully elapse before trusting the file.
		await first.evaluate(({ BrowserWindow }) => {
			const window = BrowserWindow.getAllWindows()[0]
			// Small enough that no plausible Xvfb RandR layout clamps it.
			window.setBounds({ x: 40, y: 40, width: 700, height: 500 })
		})
		await expect
			.poll(
				() =>
					first.evaluate(({ BrowserWindow }) => {
						const window = BrowserWindow.getAllWindows()[0]
						const normal = window.getNormalBounds()
						return `${normal.width}x${normal.height}`
					}),
				{ timeout: 15_000 },
			)
			.toBe('700x500')
		await delay(800)
		await expect
			.poll(
				() => {
					try {
						const state = JSON.parse(
							readFileSync(join(profile, 'window-state.json'), 'utf8'),
						)
						return state.width === 700 && state.height === 500
					} catch {
						return false
					}
				},
				{ timeout: 15_000 },
			)
			.toBe(true)
		await first.close()

		const second = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		try {
			await second.firstWindow()
			// Same mapping-latency race as the maximized restore below: the
			// bounds are applied at construction, but X11 geometry reads can
			// lag the map under parallel load — poll instead of reading once.
			await expect
				.poll(
					async () => {
						const bounds = await second.evaluate(({ BrowserWindow }) =>
							BrowserWindow.getAllWindows()[0].getBounds(),
						)
						return `${bounds.width}x${bounds.height}`
					},
					{ timeout: 15_000 },
				)
				.toBe('700x500')
		} finally {
			await second.close()
		}
	} finally {
		await x?.close()
		rmSync(profile, { recursive: true, force: true })
	}
})

test('M4 maximized state persists across launches', async () => {
	test.setTimeout(60_000)
	const profile = mkdtempSync(join(tmpdir(), 'novelive-windowmax-'))
	let x: Awaited<ReturnType<typeof privateDisplay>> | undefined
	try {
		x = await privateDisplay()
		const env = { ...process.env, NL_REPLAY: 'strict', DISPLAY: x.display }
		skipOnboarding(profile)
		const first = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		await first.firstWindow()
		await first.evaluate(({ BrowserWindow }) => {
			BrowserWindow.getAllWindows()[0].maximize()
		})
		// Same settle-out hazard as the bounds test above: the maximize
		// request is an X11 round trip and the state persist is debounced —
		// confirm the window manager actually applied the maximized state,
		// then let the debounce elapse so the file write records it.
		await expect
			.poll(
				() =>
					first.evaluate(({ BrowserWindow }) =>
						BrowserWindow.getAllWindows()[0].isMaximized(),
					),
				{ timeout: 15_000 },
			)
			.toBe(true)
		await delay(800)
		await expect
			.poll(
				() => {
					try {
						return JSON.parse(
							readFileSync(join(profile, 'window-state.json'), 'utf8'),
						).maximized
					} catch {
						return false
					}
				},
				{ timeout: 15_000 },
			)
			.toBe(true)
		await first.close()

		const second = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		try {
			await second.firstWindow()
			// `maximize()` lands on the X11 wire asynchronously after the window
			// is first mapped; under parallel test load the first read can beat
			// it. The assertion itself is unchanged — the window must end up
			// maximized — but the check waits for the window manager round trip.
			await expect
				.poll(
					() =>
						second.evaluate(({ BrowserWindow }) =>
							BrowserWindow.getAllWindows()[0].isMaximized(),
						),
					{ timeout: 15_000 },
				)
				.toBe(true)
		} finally {
			await second.close()
		}
	} finally {
		await x?.close()
		rmSync(profile, { recursive: true, force: true })
	}
})

test('M4 locale mirror is written when the interface language changes', async () => {
	const profile = mkdtempSync(join(tmpdir(), 'novelive-localemirror-'))
	const env = { ...process.env, NL_REPLAY: 'strict', NL_E2E: '1' }
	try {
		skipOnboarding(profile)
		const desktop = await electron.launch({
			executablePath: require('electron'),
			args: ['apps/desktop', `--user-data-dir=${profile}`],
			env,
		})
		try {
			const page = await desktop.firstWindow()
			await expect(
				page.getByRole('status').filter({ hasText: /^创作端已就绪$/ }),
			).toHaveText('创作端已就绪')
			await page.getByRole('link', { name: '设置', exact: true }).click()
			await page.getByLabel('界面语言', { exact: true }).selectOption('en')
			await expect(page.locator('html')).toHaveAttribute('lang', 'en')
			await expect
				.poll(() => {
					try {
						return readFileSync(join(profile, 'locale'), 'utf8')
					} catch {
						return ''
					}
				})
				.toBe('en')
		} finally {
			await desktop.close()
		}
	} finally {
		rmSync(profile, { recursive: true, force: true })
	}
})
