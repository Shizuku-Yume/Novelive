import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { armSoftTimeout } from '../../apps/desktop/src/preload/soft-timeouts'
import {
	creatorSlowError,
	isSoftTimeoutCommand,
	resolveSoftTimeoutMs,
	softTimeoutCommands,
	softTimeoutMs,
} from '../../packages/creator/src/contract'
import { commands } from '../../packages/creator/src/contract/index'

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

test('soft timeout allowlist only names registered commands', () => {
	for (const command of softTimeoutCommands)
		expect(commands[command], command).toBeDefined()
})

test('soft timeout allowlist covers the cheap reads and excludes long commands', () => {
	for (const command of [
		'library.list',
		'config.get',
		'production.get',
		'bible.get',
		'usage.list',
		'events.list',
	] as const)
		expect(isSoftTimeoutCommand(command), command).toBe(true)
	// 生成、导入、模型探测、编辑写入都不进白名单：它们本来就慢；
	// editor.open/editor.close 也不进——首次打开要复制整本作品的注册图，
	// 是秒级的会话生命周期操作而非毫秒级读取
	for (const command of [
		'editor.open',
		'editor.close',
		'production.continue',
		'production.stop',
		'production.finalizeCard',
		'production.redrawCandidates',
		'production.pickAssetCandidate',
		'import.file',
		'import.revise',
		'model.testText',
		'model.testImage',
		'model.enrichModels',
		'model.fetchProviderModels',
		'chat.send',
		'editor.rewriteScene',
		'editor.regenerateImage',
		'editor.applyRewrite',
		'config.update',
		'debug.sqliteSmoke',
	] as const)
		expect(isSoftTimeoutCommand(command), command).toBe(false)
})

test('soft timeout defaults to fifteen seconds and honors the env override', () => {
	expect(softTimeoutMs).toBe(15_000)
	expect(resolveSoftTimeoutMs({})).toBe(15_000)
	expect(resolveSoftTimeoutMs({ NL_SOFT_TIMEOUT_MS: '300' })).toBe(300)
	// 非法值回退默认，绝不产生 0/负数超时（那会立刻误报）
	expect(resolveSoftTimeoutMs({ NL_SOFT_TIMEOUT_MS: '0' })).toBe(15_000)
	expect(resolveSoftTimeoutMs({ NL_SOFT_TIMEOUT_MS: '-5' })).toBe(15_000)
	expect(resolveSoftTimeoutMs({ NL_SOFT_TIMEOUT_MS: 'abc' })).toBe(15_000)
})

test('armed timeout rejects with creator_slow and notifies exactly once', () => {
	const reject = vi.fn()
	const onSlow = vi.fn()
	armSoftTimeout({ ms: 100, reject, onSlow })
	vi.advanceTimersByTime(99)
	expect(reject).not.toHaveBeenCalled()
	vi.advanceTimersByTime(1)
	expect(reject).toHaveBeenCalledTimes(1)
	expect(reject).toHaveBeenCalledWith({ ...creatorSlowError })
	expect(reject.mock.calls[0][0].code).toBe('creator_slow')
	expect(onSlow).toHaveBeenCalledTimes(1)
	vi.advanceTimersByTime(10_000)
	expect(reject).toHaveBeenCalledTimes(1)
})

test('dispose before the deadline prevents the rejection', () => {
	const reject = vi.fn()
	const onSlow = vi.fn()
	const handle = armSoftTimeout({ ms: 100, reject, onSlow })
	vi.advanceTimersByTime(50)
	handle.dispose()
	vi.advanceTimersByTime(10_000)
	expect(reject).not.toHaveBeenCalled()
	expect(onSlow).not.toHaveBeenCalled()
})

test('cancel disarms the timer like a resolved response', () => {
	const reject = vi.fn()
	const onSlow = vi.fn()
	const handle = armSoftTimeout({ ms: 100, reject, onSlow })
	handle.cancel()
	vi.advanceTimersByTime(10_000)
	expect(reject).not.toHaveBeenCalled()
	expect(onSlow).not.toHaveBeenCalled()
})
