import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Minimize, maximize, unmaximize and input focus are window-manager-mediated
 * state transitions (ICCCM `WM_CHANGE_STATE`, EWMH `_NET_WM_STATE` and the
 * WM's focus policy): on a bare X server they are silent no-ops, so every
 * e2e assertion on them times out. Specs exercise them through `openbox`,
 * a lightweight compliant WM, started on the display the app under test
 * uses.
 */

/**
 * `_NET_SUPPORTING_WM_CHECK` exists exactly while a compliant WM runs.
 * `null` means the probe itself could not answer (xprop spawn failure, X
 * connection backlog under load) — which is NOT evidence of absence.
 */
function wmRunning(display: string): boolean | null {
	const probe = spawnSync('xprop', ['-root', '_NET_SUPPORTING_WM_CHECK'], {
		encoding: 'utf8',
		env: { ...process.env, DISPLAY: display },
	})
	if (probe.error || probe.status !== 0) return null
	return probe.stdout.includes('WINDOW')
}

/**
 * Start openbox on `display` unless a window manager already runs there, and
 * wait until it is managing the screen. The returned `close` kills only the
 * openbox instance this call spawned; a pre-existing WM is left alone.
 */
export async function startWindowManager(display: string): Promise<{
	close(): Promise<void>
}> {
	if (wmRunning(display) === true) {
		return { close: () => Promise.resolve() }
	}
	const probe = spawnSync('openbox', ['--version'], { encoding: 'utf8' })
	if (probe.error)
		throw new Error(
			'window manager required for minimize/maximize e2e: install openbox',
		)
	const wm = spawn('openbox', [], {
		env: { ...process.env, DISPLAY: display },
		stdio: 'ignore',
	})
	const exit = once(wm, 'exit')
	const deadline = Date.now() + 10_000
	let registered = false
	while (Date.now() < deadline) {
		const running = wmRunning(display)
		if (running === true) {
			registered = true
			break
		}
		// openbox exits code 1 when a WM already owns the screen — and a
		// falsy or inconclusive xprop probe is exactly how a running openbox
		// gets missed under load (xprop failing is not evidence of absence).
		// That outcome means the screen IS managed, not a failure.
		if (wm.exitCode === 1) {
			if (running === false)
				throw new Error(
					`openbox exited (code 1) on ${display} yet no window manager ` +
						'is registered — another process may be fighting over the screen',
				)
			registered = true
			break
		}
		if (wm.exitCode !== null)
			throw new Error(
				`openbox exited (code ${wm.exitCode}) before managing ${display}`,
			)
		await delay(100)
	}
	if (!registered) {
		if (wm.exitCode === null) wm.kill()
		throw new Error(
			`openbox never registered as the window manager on ${display} ` +
				'(_NET_SUPPORTING_WM_CHECK absent after 10s)',
		)
	}
	return {
		async close() {
			if (wm.exitCode === null) {
				wm.kill()
				await exit
			}
		},
	}
}
