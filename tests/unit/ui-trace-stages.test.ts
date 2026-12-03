import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/*
 * TR-1：面板阶段名必须覆盖 journal 里真实出现的每一个阶段字面量。
 * 静态扫描 packages/creator 源码里的 `stage: '<literal>'`，与面板
 * stageName 的键一一对齐——新阶段没有本地化标签时这里立刻变红，
 * 杜绝 snake_case 内部名直接漏进创作者界面。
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

function panelStageKeys(): string[] {
	const source = readFileSync(
		join(
			import.meta.dirname,
			'../../packages/ui/src/panels/trace/TracePanel.tsx',
		),
		'utf8',
	)
	const block = source.slice(
		source.indexOf('export const stageName'),
		source.indexOf('const stageLabel'),
	)
	return [...block.matchAll(/^\t'?([a-z][a-z-]*)'?:\s*msg\('/gm)].map(
		(match) => match[1],
	)
}

describe('trace panel stage labels', () => {
	it('covers every journal stage literal with a localized label', () => {
		const stages = journalStages()
		// 守护扫描本身：至少九个已知阶段，防止正则失效导致假绿。
		expect(stages.length).toBeGreaterThanOrEqual(9)
		const keys = panelStageKeys()
		for (const stage of stages) {
			expect(
				keys,
				`journal stage 「${stage}」 has no localized label in the trace panel`,
			).toContain(stage)
		}
	})

	it('has no leftover labels for stages that no longer exist', () => {
		const stages = new Set(journalStages())
		for (const key of panelStageKeys()) {
			expect(
				stages.has(key),
				`trace panel label 「${key}」 matches no journal stage literal`,
			).toBe(true)
		}
	})
})
