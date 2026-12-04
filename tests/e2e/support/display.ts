import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { startWindowManager } from './window-manager'

/**
 * X11 focus is global to a display, and Playwright workers share the one
 * display the suite runs on: a window launched by a parallel test can take
 * focus at any moment. Specs that assert focus run their Electron processes
 * on a private Xvfb display so no other window can be focused there.
 */
export async function privateDisplay() {
	const server = spawn(
		'Xvfb',
		['-displayfd', '1', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'],
		{ stdio: ['ignore', 'pipe', 'ignore'] },
	)
	let output = ''
	server.stdout.setEncoding('utf8')
	for await (const chunk of server.stdout) {
		output += chunk
		if (output.includes('\n')) break
	}
	const number = output.trim()
	if (!/^\d+$/.test(number))
		throw new Error(`Xvfb did not report a display number: ${output}`)
	const display = `:${number}`
	// The screen is deliberately larger than every size the specs resize to:
	// Chromium clamps a frameless window sized exactly to the X screen by 1px
	// per axis, which fails exact-pixel assertions without ever occurring on
	// a real desktop. Minimize/maximize need a WM on this private display —
	// no WM elsewhere can reach it.
	const wm = await startWindowManager(display)
	return {
		display,
		async close() {
			await wm.close()
			if (server.exitCode !== null) return
			server.kill()
			await once(server, 'exit')
		},
	}
}
