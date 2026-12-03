import type { CommandOutput } from '@novelive/creator/contract'
import { msg, scoped } from '../../i18n'

const t = scoped('usage')

export type UsageRecord =
	CommandOutput<'usage.list'>['records'][number]['usage']

export const all = ''

export const dayOf = (at: number) => new Date(at).toLocaleDateString('sv')

/**
 * 一条用量记录的连接身份：有供应商/连接标签时用它（两个供应商
 * 接入同一个模型 id 也不会在汇总里合并），改动前的旧行没有
 * 身份列，退回裸模型 id —— 它们本来就无从归因。
 */
export const connectionKey = (record: UsageRecord) =>
	record.connection ?? record.model

export type Granularity = 'day' | 'month'

export const phaseName: Record<string, string> = {
	import: msg('导入'),
	preview: msg('全书预览'),
	synthesize: msg('综合'),
	chat: msg('对话'),
	write: msg('写'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
}
export const phaseLabel = (phase: string) =>
	phaseName[phase] ? t(phaseName[phase]) : phase

export interface UsageTotals {
	calls: number
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
	images: number
	cost: number | null
	unpriced: number
}

export function totals(records: UsageRecord[]): UsageTotals {
	let input = 0
	let output = 0
	let cacheRead = 0
	let cacheWrite = 0
	let images = 0
	let cost = 0
	let priced = 0
	for (const record of records) {
		if (record.kind === 'image') images += record.imageCount
		else {
			input += record.inputTokens
			output += record.outputTokens
			cacheRead += record.cacheReadTokens
			cacheWrite += record.cacheWriteTokens
		}
		if (record.costUsd !== null) {
			cost += record.costUsd
			priced++
		}
	}
	return {
		calls: records.length,
		input,
		output,
		cacheRead,
		cacheWrite,
		images,
		cost: priced ? cost : null,
		unpriced: records.length - priced,
	}
}
