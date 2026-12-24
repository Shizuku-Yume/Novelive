import { afterEach, expect, it, vi } from 'vitest'
import { whenFree } from '../../../packages/creator/src/fs-error'

afterEach(() => vi.unstubAllGlobals())

const busy = (code: string) => Object.assign(new Error(code), { code })
const on = (platform: string) =>
	vi.stubGlobal('process', { ...process, platform })

it('Windows 上文件正被读取时等它放开再换；别的错误和别的系统立即报出', async () => {
	on('win32')
	let tries = 0
	await expect(
		whenFree(() => {
			if (++tries < 3) throw busy('EPERM')
			return '换好了'
		}),
	).resolves.toBe('换好了')
	expect(tries).toBe(3)

	const full = vi.fn(() => Promise.reject(busy('ENOSPC')))
	await expect(whenFree(full)).rejects.toThrow('ENOSPC')
	expect(full).toHaveBeenCalledTimes(1)

	const locked = vi.fn(() => Promise.reject(busy('EBUSY')))
	await expect(whenFree(locked)).rejects.toThrow('EBUSY')
	expect(locked.mock.calls.length).toBeGreaterThan(3)

	on('linux')
	const denied = vi.fn(() => Promise.reject(busy('EACCES')))
	await expect(whenFree(denied)).rejects.toThrow('EACCES')
	expect(denied).toHaveBeenCalledTimes(1)
})
