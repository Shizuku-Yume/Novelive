import type { AgentTool } from '@earendil-works/pi-agent-core'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { estimatedInputTokens } from '../../agent/input-budget'
import { evidencePage } from '../evidence-page'
import type { ReadToolsOptions } from './options'
import {
	decodeCursor,
	encodeCursor,
	inline,
	maximumLimit,
	page,
} from './paging'
import { notFound, toolText } from './respond'

/* ---- search_bible ---- */

export function searchBibleTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		query: str({ minLength: 1 }),
		kind: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
		cursor: opt(str()),
	})
	return {
		name: 'search_bible',
		label: 'search_bible',
		description:
			'Search bible entries (characters, locations, glossary, timeline, foreshadowing, styles, relations) by name, alias or text. ' +
			'Use it to find entry ids before read_bible_entry, or to check what the adaptation knows about a name. ' +
			'Do not use it for original-text facts (use search_source).',
		parameters,
		async execute(_id, { query, kind, limit, cursor }) {
			const entries = await options.bible.entries(options)
			const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
			const hits = entries.filter((entry) => {
				if (kind !== undefined && entry.kind !== kind) return false
				const haystack =
					`${entry.id} ${entry.name} ${entry.aliases.join(' ')} ${entry.text}`.toLowerCase()
				return tokens.every((token) => haystack.includes(token))
			})
			if (!hits.length)
				return toolText(
					`No bible entries match ${JSON.stringify(query)}${kind ? ` of kind ${kind}` : ''}. The synthesis may not know it yet — check the source text with search_source.`,
				)
			const start = decodeCursor(cursor)
			const { items } = page(hits, cursor, limit)
			const render = (lines: string[]) => {
				const end = start + lines.length
				return [
					...(end < hits.length
						? [`more results — call again with cursor "${encodeCursor(end)}"`]
						: []),
					...lines,
					'Use read_bible_entry with the ids above for full detail.',
				].join('\n')
			}
			const fits = (text: string) =>
				Buffer.byteLength(text, 'utf8') <= 4096 &&
				estimatedInputTokens(text) <= 1024
			const lines: string[] = []
			for (const entry of items) {
				const id = `- ${entry.kind}/${entry.id}`
				const line = `${id} "${inline(entry.name, 40)}" [${entry.status}]: ${inline(entry.text, 100)}`
				if (fits(render([...lines, line]))) lines.push(line)
				else if (lines.length) break
				else if (fits(render([id]))) lines.push(id)
				else throw new Error('Bible entry ID exceeds the search page size.')
			}
			return toolText(render(lines))
		},
	}
}

/* ---- read_bible_entry ---- */

export function readBibleEntryTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		kind: str({ minLength: 1 }),
		entryId: str({ minLength: 1 }),
		cursor: opt(str()),
	})
	return {
		name: 'read_bible_entry',
		label: 'read_bible_entry',
		description:
			'Read one bible entry in full: description, aliases, voice samples, visual anchors, relations, evidence paragraph ids. ' +
			'Use it after search_bible or when a tool result references an entry id. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same kind, entry id and cursor. ' +
			'kinds: character, location, relation, timeline, foreshadowing, style, glossary.',
		parameters,
		async execute(_id, { kind, entryId, cursor }) {
			const entries = await options.bible.entries(options)
			const entry = entries.find(
				(item) => item.kind === kind && item.id === entryId,
			)
			if (!entry) {
				const candidates = entries
					.filter((item) => kind === undefined || item.kind === kind)
					.map((item) => `${item.kind}/${item.id}`)
				throw notFound(`bible entry`, `${kind}/${entryId}`, candidates)
			}
			return evidencePage(
				'bible',
				[options.workId, 'series', kind, entryId],
				entry.full,
				cursor,
			)
		},
	}
}
