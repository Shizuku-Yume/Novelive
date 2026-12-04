import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * 运行记录页的文案纪律：面向创作者的行与标题绝不渲染 run id、
 * scope key、输入哈希或事件原始 JSON——这些只出现在折叠的
 * 「原始数据」里。与 ui-tool-display 同一套静态契约检查，
 * 扫描 pages/runs 全部渲染与文案模块。
 */

const dir = join(import.meta.dirname, '../../packages/ui/src/pages/runs')
const files = readdirSync(dir)
	.filter((entry) => entry.endsWith('.tsx') || entry.endsWith('.ts'))
	.map((entry) => join(dir, entry))
const sources = files.map((file) => readFileSync(file, 'utf8'))
const source = sources.join('\n')

/** 面向创作者渲染的 key 绝不含内部标识符字段名 */
const machineKeys = [
	'runId',
	'scopeKey',
	'inputHash',
	'parentRunId',
	'promptId',
	'workflowKey',
	'itemKey',
	'payload_json',
]

function copyKeys(): string[] {
	return [...source.matchAll(/(?:\bt|msg)\(\s*'((?:[^'\\]|\\.)*)'/g)].map(
		(match) => match[1],
	)
}

describe('runs page copy discipline', () => {
	it('keeps machine identifiers out of localized copy keys', () => {
		const keys = copyKeys()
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

	it('interpolates only whitelisted placeholders in creator-facing keys', () => {
		const keys = copyKeys()
		// 占位符白名单：版本号、计数、token 数、章节标题、工具名、
		// 内容名（角色/造型/场景名，来自 bible 的创作者内容）等。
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
			message: true,
			time: true,
			duration: true,
			title: true,
			index: true,
			hours: true,
			minutes: true,
			done: true,
			attempt: true,
			chapter: true,
			series: true,
			volume: true,
			name: true,
			names: true,
			operation: true,
			ordinal: true,
			round: true,
			running: true,
			queued: true,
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

	it('renders raw run data exclusively inside collapsed Details sections', () => {
		// detailJson（复制/折叠共用的一份序列化）在 JSX 中的唯一渲染点
		// 必须落在 <Details> 开标签之后。
		const detailsOpen = source.indexOf('<Details')
		expect(detailsOpen).toBeGreaterThan(-1)
		const renderUse = source.indexOf('{detailJson}')
		expect(renderUse).toBeGreaterThan(detailsOpen)
	})

	it('never renders workflowKey or itemKey as visible text', () => {
		// workflowKey/itemKey 是路由与命令的不透明身份：只允许作为
		// 数据查找的键（titles.get / labels.get）与 React key 属性，
		// 不允许作为 JSX 文本或属性值直接渲染上屏。
		// 只算「花括号里就是 key 本身」的插值（{x.itemKey} / { x.itemKey }）；
		// React 的 key= 身份属性、比较运算、对象字面量与查找调用都不是渲染。
		const directRender = [
			...source.matchAll(
				/(?<![\w=])\{\s*[a-zA-Z][\w.]*\.(workflowKey|itemKey)\s*\}/g,
			),
		]
		expect(directRender).toEqual([])
	})
})
