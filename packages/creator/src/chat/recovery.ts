import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { ChatServiceState, LaunchTurn } from './service-state'
import type { ChatStore } from './store'

function recallExcerpt(text: string, terms: RegExp[]): string | undefined {
	const hits = terms.map((term) => term.exec(text))
	if (hits.some((hit) => !hit)) return undefined
	const limit = 1200
	if (text.length <= limit) return text
	const ranges = hits.flatMap((hit) =>
		hit ? [{ start: hit.index, end: hit.index + hit[0].length }] : [],
	)
	const first = Math.min(...ranges.map(({ start }) => start))
	const last = Math.max(...ranges.map(({ end }) => end))
	if (last <= limit) return `${text.slice(0, limit)}…`
	const around = (start: number, end: number, width: number) => {
		const from = Math.min(
			text.length - width,
			Math.max(0, start - Math.max(0, Math.floor((width - (end - start)) / 2))),
		)
		const to = from + width
		return { from, to }
	}
	const windows =
		last - first <= limit
			? [around(first, last, limit)]
			: ranges
					.slice(0, Math.floor(limit / 2))
					.map(({ start, end }, _, selected) =>
						around(start, end, Math.floor(limit / selected.length) - 1),
					)
					.sort((a, b) => a.from - b.from)
	const merged: typeof windows = []
	for (const window of windows) {
		const previous = merged.at(-1)
		if (previous && window.from <= previous.to)
			previous.to = Math.max(previous.to, window.to)
		else merged.push(window)
	}
	return [
		merged[0].from > 0 ? '…' : '',
		merged.map(({ from, to }) => text.slice(from, to)).join('…'),
		merged.at(-1)?.to === text.length ? '' : '…',
	].join('')
}

/** recall_history: the originals stay in the database across compaction (spec §4.8). */
export function recallHistoryTool(
	store: ChatStore,
	sessionId: string,
): AgentTool {
	return {
		name: 'recall_history',
		label: 'recall_history',
		description:
			'Search the full original record of this conversation, including parts compacted away. Use when the creator refers to something earlier that is no longer in context, or when you need exact wording of an earlier exchange. Do not use for content that is still visible in the conversation. Parameters: query (required) — keywords to match; the result is the matching messages with their neighbours.',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Keywords to search for' },
			},
			required: ['query'],
			additionalProperties: false,
		},
		async execute(_id, args) {
			const query = String((args as { query?: unknown }).query ?? '').trim()
			if (!query)
				return {
					content: [
						{
							type: 'text' as const,
							text: 'Provide a nonempty query: the keywords you remember from the earlier exchange.',
						},
					],
					details: undefined,
					isError: true,
				}
			const rows = store.entries(sessionId)
			const terms = [...new Set(query.split(/\s+/))].map(
				(term) => new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu'),
			)
			const hits: string[] = []
			for (const row of rows) {
				if (row.kind !== 'message') continue
				const text = row.data.parts
					.flatMap((part) => {
						if (part.type === 'text' || part.type === 'reasoning')
							return [part.text]
						if (part.type === 'tool')
							return [part.name, part.input, part.result ?? '']
						if (part.type === 'proposal')
							return [
								part.proposal.prompt,
								JSON.stringify(part.proposal.payload),
							]
						if (part.type === 'subtask') return [part.label]
						return []
					})
					.join('\n')
				if (!text.trim()) continue
				const excerpt = recallExcerpt(text, terms)
				if (excerpt !== undefined) {
					const when = new Date(row.at).toISOString()
					hits.push(`[${when}] ${row.data.role}: ${excerpt}`)
				}
			}
			if (!hits.length)
				return {
					content: [
						{
							type: 'text' as const,
							text: `No earlier messages match "${query}". Try fewer or different keywords; matching requires every word to appear in the same message.`,
						},
					],
					details: undefined,
				}
			const shown = hits.slice(-8)
			return {
				content: [
					{
						type: 'text' as const,
						text: `${hits.length} message(s) match${hits.length > shown.length ? `; showing the newest ${shown.length}` : ''}:\n\n${shown.join('\n\n')}`,
					},
				],
				details: undefined,
			}
		},
	}
}

/**
 * Resume a turn parked on proposal cards once every card in the turn is
 * decided — both after a proposal.resolve and when a restored session is
 * opened. `launch` is the turn executor from turn.ts, threaded as a parameter
 * because turn.ts imports this module (no import cycle).
 */
export function resumePendingTurn(
	state: ChatServiceState,
	launch: LaunchTurn,
	sessionId: string,
	proposalId?: string,
) {
	if (state.closing || state.active.has(sessionId)) return
	const rows = state.store.entries(sessionId)
	for (const last of rows.toReversed()) {
		if (
			last.kind !== 'message' ||
			last.data.status !== undefined ||
			last.data.turn?.at(-1)?.role !== 'toolResult' ||
			!last.data.parts.some(
				(part) =>
					part.type === 'proposal' &&
					(proposalId === undefined || part.proposal.id === proposalId),
			) ||
			rows.some((row) => row.kind === 'message' && row.parentId === last.id)
		)
			continue
		const message = state.store.project(last)
		if (message.kind !== 'message') continue
		const cards = message.parts.flatMap((part) =>
			part.type === 'proposal' ? [part.proposal] : [],
		)
		if (cards.some((card) => card.status === 'pending')) continue
		const user = rows.find(
			(row) => row.kind === 'message' && row.id === last.parentId,
		)
		if (user?.kind !== 'message') continue
		launch(sessionId, message, last.data.turn, last.id, user.data.position)
		return
	}
}
