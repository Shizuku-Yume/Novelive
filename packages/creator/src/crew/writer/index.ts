import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type {
	WriterReplacement,
	WriterSettings,
} from '../../contract/config-schema'
import type {
	WriterBlock,
	WriterCatalog,
	WriterPreset,
} from '../../contract/writer'

export function selectedPreset(
	catalog: WriterCatalog | undefined,
	workPresetId: string | undefined,
	override: WriterSettings | undefined,
	defaults: WriterSettings | undefined,
): WriterPreset {
	const preset =
		catalog?.presets.find((p) => p.id === workPresetId) ??
		catalog?.presets.find((p) => p.id === catalog.defaultId)
	return {
		id: preset?.id ?? 'builtin',
		name: preset?.name ?? '编剧',
		blocks: preset?.blocks ?? [],
		preparationTools: preset?.preparationTools,
		writerSettings: override ??
			preset?.writerSettings ??
			defaults ?? { style: '', constraints: '', replacements: [] },
	}
}

type Sources = Record<Exclude<WriterBlock['source'], 'custom'>, string>
function blockDepth(b: WriterBlock) {
	return b.position === 'before_body'
		? 1
		: b.position === 'message_depth'
			? (b.depth ?? 0)
			: 0
}

export function composeWriting(
	preset: WriterPreset,
	draft: Pick<Sources, 'source' | 'bible' | 'context'> & {
		previousTail: string
	},
	notes: string,
) {
	const { style, constraints } = preset.writerSettings
	const sources: Sources = {
		style,
		constraints,
		notes,
		source: draft.source,
		bible: draft.bible,
		context: draft.context,
	}
	const active = preset.blocks
		.filter((b) => b.enabled)
		.map((b) => {
			const text = b.source === 'custom' ? b.content : sources[b.source]
			// 用户可以在多处放章尾，自动补的同场摘句只随第一块出现。
			if (b.source === 'context') sources.context = draft.previousTail
			return { ...b, text }
		})
		.filter((b) => b.text.trim())
	const prefix = active
		.filter((b) => b.position === 'system_start')
		.map((b) => b.text)
		.join('\n\n')
	// 短上下文会把不同深度压到同一插槽；深的在前，等深保留预设顺序。
	const inserts = active
		.filter((b) => b.position !== 'system_start')
		.sort((a, b) => blockDepth(b) - blockDepth(a))
	return {
		prefix,
		inject(messages: AgentMessage[]) {
			const slots = new Map<number, AgentMessage[]>()
			const head = messages[0]?.role === 'system' ? 1 : 0
			for (const b of inserts) {
				let i = Math.max(head, messages.length - blockDepth(b))
				// Preserve the provider's indivisible tool call/result pairs.
				while (i > 0 && messages[i]?.role === 'toolResult') i--
				const slot = slots.get(i) ?? []
				slot.push({ role: b.role, content: b.text, timestamp: Date.now() })
				slots.set(i, slot)
			}
			const result: AgentMessage[] = []
			for (const [i, message] of messages.entries())
				result.push(...(slots.get(i) ?? []), message)
			return [...result, ...(slots.get(messages.length) ?? [])]
		},
	}
}

const readable =
	/^(\s*(?:@caption\s+|(?:[^\s:@]+(?:\s+\(inner\))?(?:\s+as\s+[^:]+?)?)?:[ \t]*))(.*?)([ \t]+(?:wait|cont))?([ \t]+#[^\s]+)?([ \t]*)$/u
export function replaceDraft(
	text: string,
	rules: readonly WriterReplacement[] = [],
): string {
	for (const rule of rules) {
		if (rule.enabled === false) continue
		const regex = new RegExp(rule.find, rule.flags || 'g')
		if (rule.scope === 'full_script') text = text.replace(regex, rule.replace)
		else
			text = text
				.split(/(\r?\n)/)
				.map((line) => {
					const match = readable.exec(line)
					if (!match) return line
					return (
						match[1] +
						match[2].replace(regex, rule.replace) +
						match.slice(3).join('')
					)
				})
				.join('')
	}
	return text
}
