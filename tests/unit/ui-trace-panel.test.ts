import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * 运行追踪面板的文案纪律：面向创作者的行与标题绝不渲染运行 id、
 * scope key、输入哈希或事件原始 JSON——这些只出现在折叠的
 * 「详细信息」里。与 ui-tool-display 同一套静态契约检查。
 */

const source = readFileSync(
	join(
		import.meta.dirname,
		'../../packages/ui/src/panels/trace/TracePanel.tsx',
	),
	'utf8',
)

/** 面向创作者渲染的 key 绝不含内部标识符字段名 */
const machineKeys = [
	'runId',
	'scopeKey',
	'inputHash',
	'parentRunId',
	'promptId',
	'payload_json',
]

describe('trace panel copy discipline', () => {
	it('keeps machine identifiers out of localized copy keys', () => {
		const keys = [
			...source.matchAll(/(?:\bt|msg)\(\s*'((?:[^'\\]|\\.)*)'/g),
		].map((match) => match[1])
		expect(keys.length).toBeGreaterThan(20)
		for (const key of keys) {
			for (const machine of machineKeys) {
				expect(key, `${machine} leaked into copy key 「${key}」`).not.toContain(
					machine,
				)
			}
			// 文案键里不出现 JSON 结构符（插值占位符的 {{}} 除外）。
			const stripped = key.replace(/\{\{\s*\w+\s*\}\}/g, '')
			expect(stripped, `copy key 「${key}」 contains JSON`).not.toMatch(
				/[[\]{}"\\]/,
			)
		}
	})

	it('interpolates only numeric/version placeholders in creator-facing keys', () => {
		const keys = [
			...source.matchAll(/(?:\bt|msg)\(\s*'((?:[^'\\]|\\.)*)'/g),
		].map((match) => match[1])
		// 占位符白名单：版本号、计数、token 数、章节标题、工具名（工具名由
		// 后端命名、本身是面向创作者的动词短语，如 read_source）。
		const allowed: Record<string, true> = {
			version: true,
			count: true,
			input: true,
			output: true,
			cache: true,
			tokens: true,
			turn: true,
			page: true,
			total: true,
			tool: true,
			title: true,
		}
		for (const key of keys) {
			for (const match of key.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
				expect(
					allowed[match[1]],
					`copy key 「${key}」 uses non-whitelisted placeholder ${match[1]}`,
				).toBe(true)
			}
		}
	})

	it('renders raw run data exclusively inside the collapsed Details section', () => {
		// JSON.stringify 只允许出现在 <Details> 内部：找到唯一的
		// JSON.stringify 调用点与唯一的 <Details> 开标签，顺序必须正确。
		const detailsOpen = source.indexOf('<Details>')
		const stringify = source.indexOf('JSON.stringify(')
		expect(detailsOpen).toBeGreaterThan(-1)
		expect(stringify).toBeGreaterThan(detailsOpen)
		// runId/scopeKey 只允许出现在 Details 的 JSON.stringify 块里，
		// 不得作为独立的创作者可见插值。
		const beforeDetails = source.slice(0, detailsOpen)
		expect(beforeDetails).not.toContain('summary.runId')
		expect(beforeDetails).not.toContain('summary.scopeKey')
		expect(beforeDetails).not.toContain('summary.model')
	})

	it('localizes every run outcome without exposing status codes', () => {
		// outcomeMeta 必须把全部五种状态映射到 t() 文案，不允许直出状态码。
		const outcomes = source.slice(
			source.indexOf('const outcomeMeta'),
			source.indexOf('function OutcomeMark'),
		)
		for (const status of [
			'running',
			'ok',
			'partial',
			'escalated',
			'interrupted',
		]) {
			expect(outcomes).toContain(`${status}:`)
		}
		for (const label of outcomes.matchAll(/label: \(\) => t\('([^']+)'/g)) {
			expect(label[1]).not.toMatch(
				/^(running|ok|partial|escalated|interrupted)$/,
			)
		}
	})
})
