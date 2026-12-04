import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProductionSnapshot } from '../../packages/creator/src/contract'

const state = vi.hoisted(() => ({
	listeners: new Map<string, ((event: unknown, input: unknown) => void)[]>(),
	shown: [] as { title: string; body: string }[],
}))

vi.mock('electron', () => ({
	ipcMain: {
		on: (
			channel: string,
			listener: (event: unknown, input: unknown) => void,
		) => {
			const list = state.listeners.get(channel) ?? []
			list.push(listener)
			state.listeners.set(channel, list)
		},
	},
	Notification: class {
		static isSupported() {
			return true
		}
		readonly title: string
		readonly body: string
		constructor(options: { title: string; body: string }) {
			this.title = options.title
			this.body = options.body
		}
		once() {}
		show() {
			state.shown.push({ title: this.title, body: this.body })
		}
		close() {}
	},
}))

import { installNotifications } from '../../apps/desktop/src/main/notifications'

function snapshot(partial: Partial<ProductionSnapshot>): ProductionSnapshot {
	return {
		workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
		phase: 'preview',
		status: 'stopped',
		chapters: [],
		visual: null,
		spend: {
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		},
		...partial,
	} as ProductionSnapshot
}

const webContents = { send: () => {} }

function emit(input: unknown) {
	for (const listener of state.listeners.get('novelive:production-event') ?? [])
		listener({ sender: webContents }, input)
}

describe('preparation-failure notification', () => {
	beforeEach(() => {
		state.listeners.clear()
		state.shown.length = 0
	})

	function install() {
		const win = { webContents, isFocused: () => true }
		return installNotifications(
			() => win as never,
			() => {},
		)
	}

	function fire(partial: Partial<ProductionSnapshot>) {
		emit({
			type: 'production.snapshot',
			payload: snapshot(partial),
		})
	}

	it('does not fire on the first snapshot ever seen for a work, even when it is failed', () => {
		install()
		// The restart case: the work failed long ago, the creator already heard
		// about it, and the first snapshot the fresh process sees is the stale
		// failure — no transition happened, so nothing notifies.
		fire({
			preparation: {
				status: 'failed',
				stages: [],
				error: { code: 'network', message: 'offline' },
				updatedAt: 1,
			},
		})
		expect(state.shown).toEqual([])
	})

	it('fires on a real transition into failed', () => {
		install()
		fire({
			preparation: { status: 'running', stages: [], updatedAt: 1 },
		})
		expect(state.shown).toEqual([])
		fire({
			preparation: {
				status: 'failed',
				stages: [],
				error: { code: 'network', message: 'offline' },
				updatedAt: 2,
			},
		})
		expect(state.shown).toHaveLength(1)
		// A repeated failed snapshot after the notification is not a new
		// transition either — exactly one notification per failure.
		fire({
			preparation: {
				status: 'failed',
				stages: [],
				error: { code: 'network', message: 'offline' },
				updatedAt: 3,
			},
		})
		expect(state.shown).toHaveLength(1)
	})

	it('fires again when preparation fails anew after recovering', () => {
		install()
		fire({
			preparation: { status: 'running', stages: [], updatedAt: 1 },
		})
		fire({
			preparation: {
				status: 'failed',
				stages: [],
				error: { code: 'network', message: 'offline' },
				updatedAt: 2,
			},
		})
		expect(state.shown).toHaveLength(1)
		fire({
			preparation: { status: 'running', stages: [], updatedAt: 3 },
		})
		fire({
			preparation: {
				status: 'failed',
				stages: [],
				error: { code: 'network', message: 'offline again' },
				updatedAt: 4,
			},
		})
		expect(state.shown).toHaveLength(2)
	})
})

describe('invalid snapshot rejection', () => {
	beforeEach(() => {
		state.listeners.clear()
		state.shown.length = 0
	})

	function install() {
		const win = { webContents, isFocused: () => true }
		return installNotifications(
			() => win as never,
			() => {},
		)
	}

	it('drops invalid snapshots without notifying but logs the validation failure', () => {
		install()
		const errors: unknown[][] = []
		const original = console.error
		console.error = (...args: unknown[]) => {
			errors.push(args)
		}
		try {
			// Missing the required spend field — exactly the fixture drift that
			// silently disabled every notification before the rejection was
			// logged. The drop itself stays: a corrupt snapshot must never
			// reach a notification.
			emit({
				type: 'production.snapshot',
				payload: {
					workId: '1b4833c0-f854-4ca4-aec8-eea2752f030a',
					phase: 'done',
					status: 'idle',
					chapters: [],
					visual: null,
				},
			})
			expect(state.shown).toEqual([])
			expect(errors).toHaveLength(1)
			expect(errors[0][0]).toBe(
				'Novelive dropped an invalid production snapshot event',
			)
		} finally {
			console.error = original
		}
	})

	it('does not log for valid snapshots', () => {
		install()
		const errors: unknown[][] = []
		const original = console.error
		console.error = (...args: unknown[]) => {
			errors.push(args)
		}
		try {
			emit({
				type: 'production.snapshot',
				payload: snapshot({ phase: 'done', status: 'idle' }),
			})
			expect(errors).toEqual([])
		} finally {
			console.error = original
		}
	})
})
