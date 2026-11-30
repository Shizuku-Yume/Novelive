import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
	openFileHandlers: [] as Array<
		(event: { preventDefault: () => void }, path: string) => void
	>,
	messageBoxes: [] as Array<Record<string, unknown>>,
}))

vi.mock('electron', () => ({
	app: {
		on: (
			event: string,
			handler: (event: { preventDefault: () => void }, path: string) => void,
		) => {
			if (event === 'open-file') state.openFileHandlers.push(handler)
		},
		whenReady: () => Promise.resolve(),
	},
	dialog: {
		showMessageBox: (options: Record<string, unknown>) => {
			state.messageBoxes.push(options)
			return Promise.resolve({ response: 0 })
		},
	},
	ipcMain: { on: () => {} },
}))

import {
	collectPackageOpens,
	parsePackageArg,
} from '../../apps/desktop/src/main/file-association'

const originalArgv = process.argv

beforeEach(() => {
	state.openFileHandlers = []
	state.messageBoxes = []
	process.argv = ['novelive']
})

afterEach(() => {
	process.argv = originalArgv
})

describe('collectPackageOpens', () => {
	it('collects relative paths, absolute paths, and decoded file:// URIs while ignoring flags and other extensions', () => {
		const notify = vi.fn()
		process.argv = ['novelive', '--no-sandbox', 'initial.novelive']
		const opens = collectPackageOpens(notify)

		expect(opens.hasFiles()).toBe(true)
		expect(opens.take()).toBe(`${process.cwd()}/initial.novelive`)
		expect(opens.take()).toBeNull()
		expect(notify).toHaveBeenCalledTimes(1)

		opens.collect(
			[
				'--remote-debugging-port=19231',
				'/tmp/ignored.txt',
				'file:///tmp/my%20work/%E6%B5%8B%E8%AF%95.novelive',
			],
			'/tmp',
		)

		expect(opens.take()).toBe('/tmp/my work/测试.novelive')
		expect(opens.take()).toBeNull()
		expect(notify).toHaveBeenCalledTimes(2)
	})

	it('throws parsing file:// URIs that cannot be expressed as a local path', () => {
		// A non-local host is not a package path: parse-level rejection still
		// propagates so programmatic misuse is a loud error.
		expect(() =>
			parsePackageArg('file://not-a-valid-host/bad.novelive', '/tmp'),
		).toThrow()
	})

	it('surfaces malformed file:// args at the boundary and keeps collecting the rest', async () => {
		const notify = vi.fn()
		const errors: unknown[][] = []
		const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
			errors.push(args)
		})
		try {
			const opens = collectPackageOpens(notify)
			opens.collect(
				['file://not-a-valid-host/bad.novelive', 'file:///tmp/good.novelive'],
				'/tmp',
			)

			// The malformed argument is visible in the log and in a user-facing
			// dialog; it is neither swallowed nor turned into a null path.
			expect(errors).toHaveLength(1)
			expect(String(errors[0]?.[1])).toBe(
				'file://not-a-valid-host/bad.novelive',
			)
			await vi.waitFor(() => expect(state.messageBoxes).toHaveLength(1))
			expect(String(state.messageBoxes[0]?.detail)).toContain(
				'file://not-a-valid-host/bad.novelive',
			)

			// Collection continues with the remaining arguments.
			expect(opens.take()).toBe('/tmp/good.novelive')
			expect(opens.take()).toBeNull()
			expect(notify).toHaveBeenCalledTimes(1)
		} finally {
			spy.mockRestore()
		}
	})

	it('handles macOS open-file events and prevents default', () => {
		const notify = vi.fn()
		const opens = collectPackageOpens(notify)
		const preventDefault = vi.fn()
		state.openFileHandlers[0]?.({ preventDefault }, '/tmp/event.novelive')

		expect(preventDefault).toHaveBeenCalledTimes(1)
		expect(opens.take()).toBe('/tmp/event.novelive')
		expect(notify).toHaveBeenCalledTimes(1)
	})
})
