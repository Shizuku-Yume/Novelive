import type { CommandOutput, MaskedConfig } from '@novelive/creator/contract'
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
}

export function totals(records: UsageRecord[]): UsageTotals {
	let input = 0
	let output = 0
	let cacheRead = 0
	let cacheWrite = 0
	let images = 0
	for (const record of records) {
		if (record.kind === 'image') images += record.imageCount
		else {
			input += record.inputTokens
			output += record.outputTokens
			cacheRead += record.cacheReadTokens
			cacheWrite += record.cacheWriteTokens
		}
	}
	return {
		calls: records.length,
		input,
		output,
		cacheRead,
		cacheWrite,
		images,
	}
}

/** 用量行的模型显示名：优先供应商目录里的 label/name，退回连接串里
    「/ 」或「 (」前的模型段，再退回裸 model id 的最后一段（「/」或「:」后）。
    连接串与 provider 名是人读标签的后备来源，绝不直接进表格。 */
export function modelLabel(record: UsageRecord, config?: MaskedConfig): string {
	const providers = config?.providers ?? []
	if (record.provider) {
		const provider = providers.find((p) => p.name === record.provider)
		const hit = provider?.models.find((m) => m.name === record.model)
		if (hit) return hit.label?.trim() || hit.name
	} else {
		const hits = providers.flatMap((p) =>
			p.models.filter((m) => m.name === record.model),
		)
		if (hits.length === 1) return hits[0].label?.trim() || hits[0].name
	}
	const connection = record.connection?.trim()
	if (connection?.includes(' / ')) {
		const segment = connection.slice(connection.lastIndexOf(' / ') + 3)
		if (segment) return segment
	}
	const id = record.model
	if (id.includes('/')) return id.slice(id.lastIndexOf('/') + 1) || id
	if (id.includes(':')) return id.slice(id.lastIndexOf(':') + 1) || id
	return id
}
