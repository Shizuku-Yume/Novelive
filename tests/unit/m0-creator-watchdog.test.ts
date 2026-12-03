import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createCreatorWatchdog } from '../../apps/desktop/src/main/creator-watchdog'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

test('watchdog fires exactly once after the silence budget elapses', () => {
	const stalled = vi.fn()
	const watchdog = createCreatorWatchdog({ onStalled: stalled, timeoutMs: 500 })
	vi.advanceTimersByTime(499)
	expect(stalled).not.toHaveBeenCalled()
	vi.advanceTimersByTime(1)
	expect(stalled).toHaveBeenCalledTimes(1)
	// 触发即终态：定时器链条停止，不再重复上报
	vi.advanceTimersByTime(10_000)
	expect(stalled).toHaveBeenCalledTimes(1)
	watchdog.dispose()
})

test('heartbeats keep the watchdog quiet', () => {
	const stalled = vi.fn()
	const watchdog = createCreatorWatchdog({ onStalled: stalled, timeoutMs: 500 })
	// 每 200ms 一次心跳（创作端真实节奏是 2s 一次、预算 10s），永不超时
	for (let i = 0; i < 20; i++) {
		vi.advanceTimersByTime(200)
		watchdog.beat()
	}
	expect(stalled).not.toHaveBeenCalled()
	// 心跳停止后超时被重新发现
	vi.advanceTimersByTime(500)
	expect(stalled).toHaveBeenCalledTimes(1)
	watchdog.dispose()
})

test('a late heartbeat inside the budget resets the silence window', () => {
	const stalled = vi.fn()
	const watchdog = createCreatorWatchdog({ onStalled: stalled, timeoutMs: 500 })
	vi.advanceTimersByTime(499)
	watchdog.beat()
	vi.advanceTimersByTime(499)
	expect(stalled).not.toHaveBeenCalled()
	vi.advanceTimersByTime(1)
	expect(stalled).toHaveBeenCalledTimes(1)
	watchdog.dispose()
})

test('dispose before the deadline prevents the stall report', () => {
	const stalled = vi.fn()
	const watchdog = createCreatorWatchdog({ onStalled: stalled, timeoutMs: 500 })
	vi.advanceTimersByTime(300)
	watchdog.dispose()
	vi.advanceTimersByTime(10_000)
	expect(stalled).not.toHaveBeenCalled()
})

test('dispose after firing is a no-op', () => {
	const stalled = vi.fn()
	const watchdog = createCreatorWatchdog({ onStalled: stalled, timeoutMs: 100 })
	vi.advanceTimersByTime(100)
	expect(stalled).toHaveBeenCalledTimes(1)
	watchdog.dispose()
	vi.advanceTimersByTime(10_000)
	expect(stalled).toHaveBeenCalledTimes(1)
})

test('default budget comes from NL_WATCHDOG_MS when no explicit timeout is passed', () => {
	const stalled = vi.fn()
	const previous = process.env.NL_WATCHDOG_MS
	process.env.NL_WATCHDOG_MS = '250'
	try {
		const watchdog = createCreatorWatchdog({ onStalled: stalled })
		vi.advanceTimersByTime(249)
		expect(stalled).not.toHaveBeenCalled()
		vi.advanceTimersByTime(1)
		expect(stalled).toHaveBeenCalledTimes(1)
		watchdog.dispose()
	} finally {
		if (previous === undefined) delete process.env.NL_WATCHDOG_MS
		else process.env.NL_WATCHDOG_MS = previous
	}
})
