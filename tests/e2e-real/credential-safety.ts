import { mkdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type { Locator, TestInfo } from '@playwright/test'

const TMPFS = 0x01021994
const RAMFS = 0x858458f6

/** /proc/swaps 里会落盘的交换设备/文件；zram 是内存压缩盘，不算落盘。 */
function diskBackedSwaps() {
	let content: string
	try {
		content = readFileSync('/proc/swaps', 'utf8')
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
			return []
		throw error
	}
	return content
		.split('\n')
		.slice(1)
		.map((line) => line.trim().split(/\s+/)[0] ?? '')
		.filter((device) => device && !/^\/dev\/zram\d+$/.test(device))
}

function refuseDiskBackedSwap() {
	const swaps = diskBackedSwaps()
	if (swaps.length)
		throw new Error(
			`拒绝输入供应商凭据：系统存在落盘交换（${swaps.join('、')}），tmpfs 内存页可能换出到磁盘；请改用 zram 交换或关闭落盘交换。`,
		)
}

export function ramDirectory(path: string): string {
	let existing = path
	for (;;) {
		try {
			if (![TMPFS, RAMFS].includes(statfsSync(existing).type >>> 0))
				throw new Error(
					`实跑工作目录 ${path} 必须位于 tmpfs 或 ramfs；请设置 NL_REAL_RUN_ROOT。`,
				)
			break
		} catch (error) {
			if (
				!(error instanceof Error && 'code' in error && error.code === 'ENOENT')
			)
				throw error
			existing = dirname(existing)
		}
	}
	mkdirSync(path, { recursive: true, mode: 0o700 })
	const canonical = realpathSync(path)
	const type = statfsSync(canonical).type >>> 0
	if (![TMPFS, RAMFS].includes(type))
		throw new Error(`实跑工作目录 ${canonical} 必须位于 tmpfs 或 ramfs。`)
	if (type === TMPFS) refuseDiskBackedSwap()
	return canonical
}

function ramRoot() {
	return ramDirectory(resolve(process.env.NL_REAL_RUN_ROOT || '/dev/shm/ac-14'))
}

function runId() {
	const id = process.env.NL_REAL_RUN_ID ?? `${Date.now()}-${process.pid}`
	if (!/^\d+-\d+$/.test(id)) throw new Error('实跑目录标识无效。')
	process.env.NL_REAL_RUN_ID = id
	return id
}

export function realRunDirectory() {
	return ramDirectory(resolve(ramRoot(), `real-${runId()}`))
}

export function realOutputDirectory() {
	return ramDirectory(resolve(realRunDirectory(), 'playwright'))
}

export function inside(parent: string, path: string) {
	const subpath = relative(parent, path)
	return (
		subpath !== '' &&
		subpath !== '..' &&
		!subpath.startsWith('../') &&
		!isAbsolute(subpath)
	)
}

/** 配置加载时即拒绝会写盘的报告器注入：报告器在测试运行前创建，测试内检查太晚。 */
export function rejectReporterOverrides() {
	if (process.env.PW_TEST_REPORTER !== undefined)
		throw new Error(
			'拒绝输入供应商凭据：PW_TEST_REPORTER 会追加可能写盘的报告器，请取消设置。',
		)
	const overrides = process.argv.slice(2)
	if (
		overrides.some(
			(arg) =>
				arg === '--reporter' || arg === '-r' || arg.startsWith('--reporter='),
		)
	)
		throw new Error(
			'拒绝输入供应商凭据：不允许通过 CLI 覆盖 Playwright 报告器。',
		)
}

export function assertCredentialSafety(info: TestInfo) {
	for (const name of [
		'DEBUG',
		'DEBUG_FILE',
		'PWDEBUG',
		'PWDEBUGIMPL',
		'npm_config_pwdebug',
		'npm_package_config_pwdebug',
	]) {
		if (process.env[name] !== undefined)
			throw new Error(`拒绝输入供应商凭据：请取消设置 ${name}。`)
	}
	const { trace, video, screenshot } = info.project.use
	for (const [name, option] of Object.entries({ trace, video, screenshot })) {
		if (
			option !== undefined &&
			option !== 'off' &&
			(!option || typeof option !== 'object' || option.mode !== 'off')
		)
			throw new Error(`拒绝输入供应商凭据：Playwright ${name} 必须关闭。`)
	}
	if (
		info.config.reporter.some(
			([name]) => !['dot', 'line', 'list', 'null'].includes(name),
		)
	)
		throw new Error(
			'拒绝输入供应商凭据：只允许 Playwright 终端报告器（dot、line、list、null）。',
		)
	const expected = realOutputDirectory()
	if (info.project.outputDir !== expected)
		throw new Error(
			'拒绝输入供应商凭据：请勿用 --output 覆盖内存中的 Playwright 输出目录。',
		)
	if (!inside(expected, ramDirectory(info.outputDir)))
		throw new Error('拒绝运行：Playwright 输出目录未处于已验证内存目录中。')
	const overrides = process.argv.slice(2)
	if (
		overrides.some((arg) =>
			/^(?:--trace|--video|--screenshot)(?:=|$)/.test(arg),
		)
	)
		throw new Error(
			'拒绝输入供应商凭据：不允许通过 CLI 覆盖 Playwright 录制选项。',
		)
	if (
		overrides.some((arg) => arg === '--output' || arg.startsWith('--output='))
	)
		throw new Error(
			'拒绝输入供应商凭据：不允许通过 CLI 覆盖 Playwright 输出目录。',
		)
	rejectReporterOverrides()
}

/** playwright-core logs literal fill/type text in action progress; evaluate's pw:api entry does not include its argument. */
export async function enterSecret(
	locator: Locator,
	value: string,
	timeout = 5000,
) {
	const length = await locator.evaluate(
		(element, next) => {
			const field = element as HTMLInputElement | HTMLTextAreaElement
			const prototype =
				field instanceof HTMLTextAreaElement
					? HTMLTextAreaElement.prototype
					: HTMLInputElement.prototype
			const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
			if (!setter) throw new Error('无法安全写入凭据输入框。')
			setter.call(field, next)
			field.dispatchEvent(new Event('input', { bubbles: true }))
			return field.value.length
		},
		value,
		{ timeout },
	)
	if (length !== value.length)
		throw new Error(`密文输入长度 ${length}，期望 ${value.length}。`)
}
