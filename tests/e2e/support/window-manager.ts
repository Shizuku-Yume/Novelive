import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { availableParallelism, loadavg } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)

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
 * `unreachable` means the probe itself could not answer (xprop spawn failure,
 * X server gone, or connection backlog under load) — NOT evidence of absence.
 */
async function wmState(
	display: string,
): Promise<'managed' | 'unmanaged' | 'unreachable'> {
	try {
		const { stdout } = await run(
			'xprop',
			['-root', '_NET_SUPPORTING_WM_CHECK'],
			{
				encoding: 'utf8',
				env: { ...process.env, DISPLAY: display },
				timeout: 3000,
			},
		)
		return stdout.includes('WINDOW') ? 'managed' : 'unmanaged'
	} catch {
		return 'unreachable'
	}
}

function wmStartupBudgetMs(): number {
	const cores = Math.max(1, availableParallelism())
	const load = loadavg()[0] ?? 0
	const factor = Math.max(1, Math.min(3, load / cores))
	return Math.round(15_000 * factor)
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
	{
		users: number
		ready: Promise<void>
		stop(): Promise<void>
	}
>()

async function awaitManaged(
	display: string,
	wm: { exitCode: number | null; kill(signal?: NodeJS.Signals): boolean },
	observedExit: Promise<unknown>,
	isPrivate: boolean,
): Promise<void> {
	const budgetMs = wmStartupBudgetMs()
	const deadline = Date.now() + budgetMs
	let exitObservedAt: number | undefined
	for (;;) {
		const state = await wmState(display)
		// The screen is managed once the atom appears — regardless of which
		// openbox instance won.
		if (state === 'managed') return
		if (wm.exitCode !== null) {
			if (isPrivate || wm.exitCode !== 1 || state === 'unreachable')
				throw new Error(
					`openbox exited (code ${wm.exitCode}, state=${state}) before managing ${display}`,
				)
			// Shared display race: another openbox may be winning the WM selection.
			// Allow a short grace window for it to register, then fail rather than
			// spinning until the full budget expires.
			exitObservedAt ??= Date.now()
			if (Date.now() - exitObservedAt >= 5_000)
				throw new Error(
					`openbox exited (code 1) and no competing WM registered on ${display}`,
				)
		}
		if (Date.now() >= deadline) {
			if (wm.exitCode === null) {
				wm.kill('SIGTERM')
				await Promise.race([observedExit, delay(2_000)]).catch(() => {})
				if (wm.exitCode === null) wm.kill('SIGKILL')
			}
			throw new Error(
				`no window manager ever registered on ${display} ` +
					`(_NET_SUPPORTING_WM_CHECK absent after ${Math.round(budgetMs / 1000)}s)`,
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
export async function startWindowManager(
	display: string,
	options?: { private?: boolean },
): Promise<{
	close(): Promise<void>
}> {
	let entry = launches.get(display)
	if (!entry) {
		const initial = await wmState(display)
		if (initial === 'managed') return { close: async () => {} }
		const probe = spawnSync('openbox', ['--version'], { encoding: 'utf8' })
		if (probe.error)
			throw new Error(
				'window manager required for minimize/maximize e2e: install openbox',
			)
		const wm = spawn('openbox', ['--sm-disable'], {
			env: { ...process.env, DISPLAY: display },
			stdio: 'ignore',
		})
		const observedExit = once(wm, 'exit')
		observedExit.catch(() => {})
		const ready = awaitManaged(
			display,
			wm,
			observedExit,
			options?.private ?? false,
		)
		entry = {
			users: 0,
			ready,
			async stop() {
				if (wm.exitCode !== null) return
				wm.kill('SIGTERM')
				await Promise.race([observedExit, delay(2_000)]).catch(() => {})
				if (wm.exitCode === null) {
					wm.kill('SIGKILL')
					await Promise.race([observedExit, delay(1_000)]).catch(() => {})
				}
			},
		}
		launches.set(display, entry)
		ready.catch(() => {
			if (launches.get(display) === entry) launches.delete(display)
		})
	}
	entry.users += 1
	try {
		await entry.ready
	} catch (error) {
		entry.users -= 1
		if (entry.users <= 0 && launches.get(display) === entry)
			launches.delete(display)
		throw error
	}
	let released = false
	return {
		async close() {
			if (released) return
			released = true
			const current = launches.get(display)
			if (!current) return
			current.users -= 1
			if (current.users <= 0) {
				launches.delete(display)
				await current.stop()
			}
		},
	}
}
