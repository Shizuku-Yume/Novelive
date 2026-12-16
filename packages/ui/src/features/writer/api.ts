import {
	type Command,
	type CommandInput,
	type CommandOutput,
	validateReplacementRegex,
	type WriterReplacement,
} from '@novelive/creator/contract'
import { scoped } from '../../i18n'

const t = scoped('writer')
export type Preset = CommandOutput<'writer.presets.save'>
export type Block = Preset['blocks'][number]
export type Trial = CommandOutput<'writer.presets.test'>
export type Catalog = CommandOutput<'writer.presets.list'>
export const call = <K extends Command>(command: K, input: CommandInput<K>) =>
	window.novelive.call(command, input).promise

export const materials = [
	'style',
	'notes',
	'bible',
	'source',
	'context',
	'constraints',
] as const
export function newBlock(source: Block['source']): Block {
	return {
		id: crypto.randomUUID(),
		name: sources()[source],
		enabled: true,
		source,
		content: '',
		role: source === 'source' ? 'user' : 'system',
		position:
			source === 'constraints'
				? 'end'
				: source === 'context'
					? 'message_depth'
					: 'before_body',
		...(source === 'context' ? { depth: 1 } : {}),
	}
}
export function blank(name: string): Preset {
	return {
		id: crypto.randomUUID(),
		name,
		blocks: [
			{
				...newBlock('custom'),
				name: t('系统提示词'),
				position: 'system_start',
			},
			...materials.map(newBlock),
		],
		writerSettings: { style: '', constraints: '', replacements: [] },
	}
}
export const sources = () => ({
	custom: t('文本提示'),
	style: t('文风说明'),
	constraints: t('输出约束'),
	notes: t('备料笔记'),
	bible: t('设定集'),
	source: t('本章原文'),
	context: t('上章结尾'),
})
export function validate(value: Preset) {
	if (
		typeof value?.name !== 'string' ||
		!value.name.trim() ||
		typeof value.id !== 'string' ||
		!value.id
	)
		return t('请检查预设名称与标识。')
	if (!Array.isArray(value.blocks)) return t('请检查提示块列表。')
	const seen = new Set<string>()
	for (const [index, b] of value.blocks.entries()) {
		if (
			typeof b?.name !== 'string' ||
			!b.name.trim() ||
			typeof b.id !== 'string' ||
			!b.id ||
			seen.has(b.id) ||
			!Object.hasOwn(sources(), b.source) ||
			!['system', 'user'].includes(b.role) ||
			!['system_start', 'before_body', 'message_depth', 'end'].includes(
				b.position,
			) ||
			(b.position === 'system_start' && b.role !== 'system') ||
			(b.position === 'message_depth' &&
				(b.depth === undefined || !Number.isInteger(b.depth) || b.depth < 0)) ||
			typeof b.content !== 'string' ||
			typeof b.enabled !== 'boolean'
		)
			return t('第 {{n}} 个提示块：检查名称、角色、位置与深度。', {
				n: index + 1,
			})
		seen.add(b.id)
	}
	const w = value.writerSettings
	if (
		!w ||
		typeof w.style !== 'string' ||
		typeof w.constraints !== 'string' ||
		!Array.isArray(w.replacements)
	)
		return t('请检查编剧设置中的文风、约束和正则列表。')
	for (const [index, rule] of w.replacements.entries()) {
		if (
			!rule ||
			typeof rule.find !== 'string' ||
			typeof rule.replace !== 'string' ||
			(rule.flags !== undefined && typeof rule.flags !== 'string') ||
			(rule.name !== undefined && typeof rule.name !== 'string') ||
			(rule.enabled !== undefined && typeof rule.enabled !== 'boolean') ||
			(rule.scope !== undefined &&
				!['body', 'full_script'].includes(rule.scope)) ||
			validateReplacementRegex(rule.find, rule.flags)
		)
			return t('第 {{n}} 条正则：请检查匹配表达式与标志。', { n: index + 1 })
	}
}
export function parseFile(text: string): unknown {
	try {
		return JSON.parse(text.replace(/^\uFEFF/, ''))
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		const pos = /position (\d+)/.exec(error.message)
		const rows = text.slice(0, pos ? Number(pos[1]) : text.length).split('\n')
		throw new Error(
			t('文件第 {{line}} 行第 {{column}} 列：格式错误。', {
				line: rows.length,
				column: (rows.at(-1)?.length ?? 0) + 1,
			}),
		)
	}
}
export function rulesFromFile(data: unknown): WriterReplacement[] {
	const root = data as {
		regex_scripts?: unknown[]
		extensions?: { regex_scripts?: unknown[] }
		data?: { extensions?: { regex_scripts?: unknown[] } }
		replacements?: unknown[]
	}
	const rows = Array.isArray(data)
		? data
		: (root?.regex_scripts ??
			root?.extensions?.regex_scripts ??
			root?.data?.extensions?.regex_scripts ??
			root?.replacements ?? [data])
	if (!Array.isArray(rows))
		throw new Error(t('请检查编剧设置中的文风、约束和正则列表。'))
	return rows.map((v, index) => {
		const n = index + 1
		if (
			v?.promptOnly ||
			(Array.isArray(v?.placement) &&
				v.placement.length &&
				!v.placement.includes(2))
		)
			throw new Error(t('第 {{n}} 条规则不是输出替换。', { n }))
		const expression = v?.findRegex ?? v?.find ?? v?.pattern
		const literal =
			typeof expression === 'string' && expression.match(/^\/(.*)\/([a-z]*)$/s)
		const find = literal ? literal[1] : expression
		const flags = literal ? literal[2] : (v?.flags ?? 'g')
		const replace = v?.replaceString ?? v?.replace
		if (
			typeof find !== 'string' ||
			typeof flags !== 'string' ||
			typeof replace !== 'string' ||
			typeof (v.name ?? v.scriptName ?? '') !== 'string' ||
			typeof (v.enabled ?? !v.disabled) !== 'boolean' ||
			(v.scope !== undefined && !['body', 'full_script'].includes(v.scope)) ||
			validateReplacementRegex(find, flags)
		)
			throw new Error(t('第 {{n}} 条正则：请检查匹配表达式与标志。', { n }))
		return {
			name: v.name ?? v.scriptName ?? '',
			find,
			flags,
			replace,
			enabled: v.enabled ?? !v.disabled,
			scope: v.scope === 'full_script' ? 'full_script' : 'body',
		}
	})
}
export async function download(id: string) {
	const { fileName, json } = await call('writer.presets.export', { id })
	const url = URL.createObjectURL(
		new Blob([json], { type: 'application/json;charset=utf-8' }),
	)
	const link = document.createElement('a')
	link.download = fileName
	link.href = url
	link.click()
	window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
export function prose(text: string) {
	return text
		.split('\n')
		.filter((row) => !/^source\s/.test(row))
		.map((row) =>
			row
				.replace(/^scene\s+/, '')
				.replace(/^\w*:\s*/, '')
				.replace(/\s+#[0-9a-z]+\s*$/i, ''),
		)
		.join('\n')
		.trim()
}

export function describeIssue(message: string) {
	const point = /第\s*(\d+)\s*场(?:第\s*(\d+)\s*行)?/.exec(message)
	const where = point?.[2]
		? t('第 {{scene}} 场第 {{line}} 行', { scene: point[1], line: point[2] })
		: point
			? t('第 {{scene}} 场', { scene: point[1] })
			: t('整章')
	const issue = /未登记的角色/.test(message)
		? t('说话人尚未登记，请使用设定集中的角色。')
		: /出处|覆盖/.test(message)
			? t('请按顺序完整覆盖原文段落。')
			: /素材/.test(message)
				? t('请检查引用的素材。')
				: t('请检查本段剧本格式。')
	return where + ' · ' + issue
}
