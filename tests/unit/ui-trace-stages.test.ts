import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * TR-1：运行记录页的展示名必须覆盖 journal 里真实出现的每一个
 * 阶段 / 步骤 / 操作字面量。静态扫描 packages/creator 源码里的
 * `stage: '<literal>'`、合同里的 stepId 全集、以及 prompts 目录的
 * prompt id 全集，与 traceText 模块的键一一对齐——新阶段/步骤/操作
 * 没有本地化标签时这里立刻变红，杜绝 snake_case 内部名漏进创作者界面。
 */

function* walk(directory: string): Generator<string> {
	for (const entry of readdirSync(directory)) {
		const full = join(directory, entry)
		if (statSync(full).isDirectory()) {
			if (entry === 'node_modules' || entry.startsWith('.')) continue
			yield* walk(full)
		} else if (entry.endsWith('.ts')) {
			yield full
		}
	}
}

function journalStages(): string[] {
	const root = join(import.meta.dirname, '../../packages/creator/src')
	const stages = new Set<string>()
	for (const file of walk(root)) {
		const source = readFileSync(file, 'utf8')
		// 只计对象字面量的 stage 字段（journal 写入点的形态）：类型注解
		// `(stage: 'read' | 'parse') => void` 里的字面量是导入管线的进度名，
		// 在导入页本地化（ImportPage），从不进入 run journal——它们的字面量
		// 后随 ` |` 或 `)`，对象字面量后随逗号/换行/闭合花括号。
		for (const match of source.matchAll(
			/\bstage:\s*'([a-z][a-z-]*)'(?=\s*[,}\n])/g,
		))
			stages.add(match[1])
	}
	return [...stages].sort()
}

/** 合同 stepId 全集：从 agent-trace.ts 的 oneOf 字面量直接读出。 */
function contractStepIds(): string[] {
	const source = readFileSync(
		join(
			import.meta.dirname,
			'../../packages/creator/src/contract/agent-trace.ts',
		),
		'utf8',
	)
	const block = source.slice(
		source.indexOf('const stepId'),
		source.indexOf('const subject'),
	)
	return [...block.matchAll(/'([a-z]+)',?/g)].map((match) => match[1])
}

/** prompt id 全集：prompts 目录里的每一个 .md 文件名都是一个操作。 */
function promptIds(): string[] {
	const dir = join(import.meta.dirname, '../../packages/creator/src/prompts')
	return readdirSync(dir)
		.filter((entry) => entry.endsWith('.md'))
		.map((entry) => entry.slice(0, -3))
		.sort()
}

function traceTextBlock(marker: string, end: string): string {
	const source = readFileSync(
		join(import.meta.dirname, '../../packages/ui/src/pages/runs/traceText.ts'),
		'utf8',
	)
	return source.slice(source.indexOf(marker), source.indexOf(end))
}

function tableKeys(block: string): string[] {
	return [...block.matchAll(/^\t'?([a-z][a-z0-9.-]*)'?:\s*msg\('/gm)].map(
		(match) => match[1],
	)
}

describe('runs page stage/step/operation labels', () => {
	it('covers every journal stage literal with a localized label', () => {
		const stages = journalStages()
		// 守护扫描本身：至少九个已知阶段，防止正则失效导致假绿。
		expect(stages.length).toBeGreaterThanOrEqual(9)
		const keys = tableKeys(
			traceTextBlock('export const stageName', 'export const stageLabel'),
		)
		for (const stage of stages) {
			expect(
				keys,
				`journal stage 「${stage}」 has no localized label in stageName`,
			).toContain(stage)
		}
	})

	it('has no leftover stage labels for stages that no longer exist', () => {
		const stages = new Set(journalStages())
		for (const key of tableKeys(
			traceTextBlock('export const stageName', 'export const stageLabel'),
		)) {
			expect(
				stages.has(key),
				`stageName label 「${key}」 matches no journal stage literal`,
			).toBe(true)
		}
	})

	it('covers every contract stepId with a localized step label', () => {
		const steps = contractStepIds()
		expect(steps.length).toBeGreaterThanOrEqual(10)
		const keys = tableKeys(
			traceTextBlock('export const stepName', 'export const stepLabel'),
		)
		for (const step of steps) {
			expect(
				keys,
				`contract step 「${step}」 has no localized label in stepName`,
			).toContain(step)
		}
		for (const key of keys) {
			expect(
				steps.includes(key),
				`stepName label 「${key}」 matches no contract stepId`,
			).toBe(true)
		}
	})

	it('covers every prompt id with a localized operation label', () => {
		const prompts = promptIds()
		expect(prompts.length).toBeGreaterThanOrEqual(20)
		const keys = tableKeys(
			traceTextBlock(
				'export const operationName',
				'export const operationLabel',
			),
		)
		for (const prompt of prompts) {
			expect(
				keys,
				`prompt id 「${prompt}」 has no localized label in operationName`,
			).toContain(prompt)
		}
	})
})
