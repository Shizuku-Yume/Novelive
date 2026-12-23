import { spawn } from 'node:child_process'
import { once } from 'node:events'

/**
 * Electron 没有无头模式，且会优先连上当前桌面的 Wayland，绕过 xvfb-run。
 * 统一在 Linux 上自开一块虚拟屏幕，测试窗口不会出现在开发者桌面上。
 */
export default async function headlessDisplay() {
	if (process.platform !== 'linux') return
	const server = spawn(
		'Xvfb',
		['-displayfd', '3', '-screen', '0', '2000x1200x24', '-nolisten', 'tcp'],
		{ stdio: ['ignore', 'ignore', 'ignore', 'pipe'] },
	)
	const ready = server.stdio[3]
	if (!ready) throw new Error('无法读取虚拟屏幕编号。')
	const [display] = await Promise.race([
		once(ready, 'data'),
		once(server, 'error').then(([error]) => {
			throw error
		}),
	])
	delete process.env.WAYLAND_DISPLAY
	delete process.env.XAUTHORITY
	process.env.XDG_SESSION_TYPE = 'x11'
	process.env.DISPLAY = `:${String(display).trim()}`
	return () => {
		server.kill()
	}
}
