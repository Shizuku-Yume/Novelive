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
 * One shared openbox launch per display. The X server offers no way to ask
 * "is a WM starting up?": `_NET_SUPPORTING_WM_CHECK` appears only once
 * openbox has fully registered, and under parallel-suite load that can take
 * seconds. Any second openbox spawned for the same screen in that window
 * exits code 1 the moment it notices the race — sometimes even when the
 * winner never becomes visible to xprop — so spawning twice is a guaranteed
 * lose. The first caller's launch is shared with every later caller on the
 * same display; the last close kills the instance this module started.
 */
const launches = new Map<
	string,
	{ users: number; ready: Promise<void>; kill(): void }
>()

async function awaitManaged(
	display: string,
	wm: { exitCode: number | null; kill(): void },
	observedExit: Promise<unknown>,
): Promise<void> {
	const deadline = Date.now() + 10_000
	for (;;) {
		// The screen is managed once the atom appears — regardless of which
		// openbox instance won. A spawned instance exiting code 1 in the
		// meantime is the expected race outcome, not a failure.
		if (wmRunning(display) === true) return
		if (wm.exitCode !== null && wm.exitCode !== 1)
			throw new Error(
				`openbox exited (code ${wm.exitCode}) before managing ${display}`,
			)
		if (Date.now() >= deadline) {
			if (wm.exitCode === null) {
				wm.kill()
				await observedExit.catch(() => {})
			}
			throw new Error(
				`no window manager ever registered on ${display} ` +
					'(_NET_SUPPORTING_WM_CHECK absent after 10s)',
			)
		}
		await delay(100)
	}
}

/**
 * Ensure a window manager runs on `display`, sharing one openbox launch
 * across concurrent callers. The returned `close` releases this caller's
 * share; the instance dies with the last release.
 */
export async function startWindowManager(display: string): Promise<{
	close(): Promise<void>
}> {
	if (wmRunning(display) !== true) {
		const probe = spawnSync('openbox', ['--version'], { encoding: 'utf8' })
		if (probe.error)
			throw new Error(
				'window manager required for minimize/maximize e2e: install openbox',
			)
	}
	let entry = launches.get(display)
	if (!entry) {
		const wm = spawn('openbox', [], {
			env: { ...process.env, DISPLAY: display },
			stdio: 'ignore',
		})
		const observedExit = once(wm, 'exit')
		observedExit.catch(() => {})
		const ready = awaitManaged(display, wm, observedExit)
		entry = {
			users: 0,
			ready,
			kill() {
				if (wm.exitCode === null) wm.kill()
			},
		}
		launches.set(display, entry)
		ready.catch(() => {
			if (launches.get(display) === entry) launches.delete(display)
		})
	}
	entry.users += 1
	await entry.ready
	let released = false
	return {
		close() {
			if (released) return Promise.resolve()
			released = true
			const current = launches.get(display)
			if (!current) return Promise.resolve()
			current.users -= 1
			if (current.users <= 0) {
				launches.delete(display)
				current.kill()
			}
			return Promise.resolve()
		},
	}
}
