import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { startWindowManager } from './window-manager'

async function stopServer(server: ChildProcess): Promise<void> {
	if (server.exitCode !== null) return
	const exited = once(server, 'exit').catch(() => {})
	server.kill('SIGTERM')
	await Promise.race([exited, delay(3_000)])
	if (server.exitCode === null) {
		server.kill('SIGKILL')
		await Promise.race([exited, delay(1_000)])
	}
}

async function launchPrivateDisplayOnce() {
	const server = spawn(
		'Xvfb',
		['-displayfd', '1', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'],
		{ stdio: ['ignore', 'pipe', 'pipe'] },
	)
	let stderr = ''
	server.stderr?.setEncoding('utf8')
	server.stderr?.on('data', (chunk: string) => {
		if (stderr.length < 4096) stderr += chunk
	})
	try {
		const { promise, resolve, reject } = Promise.withResolvers<string>()
		let output = ''
		let settled = false
		const timer = setTimeout(() => {
			if (settled) return
			settled = true
			reject(
				new Error(
					`Xvfb timed out reporting a display number${stderr ? `: ${stderr.trim()}` : ''}`,
				),
			)
		}, 10_000)
		server.once('error', (error) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			reject(error)
		})
		server.once('exit', (code, signal) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			reject(
				new Error(
					`Xvfb exited (${code ?? signal}) before reporting a display number${stderr ? `: ${stderr.trim()}` : ''}`,
				),
			)
		})
		server.stdout.setEncoding('utf8')
		server.stdout.on('data', (chunk: string) => {
			if (settled) return
			output += chunk
			if (!output.includes('\n')) return
			settled = true
			clearTimeout(timer)
			resolve(output.trim())
		})
		const number = await promise
		if (!/^\d+$/.test(number))
			throw new Error(`Xvfb did not report a display number: ${number}`)
		const display = `:${number}`
		// The screen is deliberately larger than every size the specs resize to:
		// Chromium clamps a frameless window sized exactly to the X screen by 1px
		// per axis, which fails exact-pixel assertions without ever occurring on
		// a real desktop. Minimize/maximize need a WM on this private display —
		// no WM elsewhere can reach it.
		const wm = await startWindowManager(display, { private: true })
		return {
			display,
			async close() {
				await wm.close()
				await stopServer(server)
			},
		}
	} catch (error) {
		await stopServer(server)
		throw error
	}
}

/**
 * X11 focus is global to a display, and Playwright workers share the one
 * display the suite runs on: a window launched by a parallel test can take
 * focus at any moment. Specs that assert focus run their Electron processes
 * on a private Xvfb display so no other window can be focused there.
 */
export async function privateDisplay() {
	const maxAttempts = 3
	let lastError: unknown
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await launchPrivateDisplayOnce()
		} catch (error) {
			lastError = error
			if (attempt < maxAttempts) await delay(200 * attempt)
		}
	}
	throw lastError
}
