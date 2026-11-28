import { readBible } from '../synthesis/patch'
import type { ReadToolsOptions } from './read-tools'

/**
 * Compact bible access for the chat read tools: loads the merged series-scope
 * bible once per call batch and renders entries as dense, id-anchored text.
 * Entries stay textual so the model can quote them without re-reading files.
 */

export interface BibleEntrySummary {
	kind: string
	id: string
	name: string
	aliases: string[]
	status: string
	/** One-line dense description for search results. */
	text: string
	/** Multi-line full rendering for read_bible_entry. */
	full: string
}

export interface ReadBible {
	entries(options: ReadToolsOptions): Promise<BibleEntrySummary[]>
}

function inline(text: string, limit: number): string {
	const folded = text.replace(/\s+/g, ' ').trim()
	return folded.length > limit ? `${folded.slice(0, limit)}…` : folded
}

function names(record: Record<string, unknown>): {
	name: string
	aliases: string[]
} {
	const name =
		(typeof record.name === 'string' && record.name) ||
		(typeof record.original === 'string' && record.original) ||
		(typeof record.written === 'string' && record.written) ||
		''
	const aliases = Array.isArray(record.aliases)
		? record.aliases.filter(
				(alias): alias is string => typeof alias === 'string',
			)
		: []
	return { name, aliases }
}

function prose(
	record: Record<string, unknown>,
	fields: readonly string[],
): string {
	return fields
		.flatMap((field) => {
			const value = record[field]
			return typeof value === 'string' && value.trim() ? [value] : []
		})
		.join(' ')
}

function evidenceLines(record: Record<string, unknown>): string[] {
	if (!Array.isArray(record.evidence)) return []
	const refs = record.evidence.flatMap((ref) => {
		if (!ref || typeof ref !== 'object') return []
		const { chapterId, paragraphId } = ref as {
			chapterId?: unknown
			paragraphId?: unknown
		}
		return typeof chapterId === 'string' && typeof paragraphId === 'string'
			? [`${chapterId} ${paragraphId}`]
			: []
	})
	return refs.length
		? [
				`evidence: ${refs.slice(0, 8).join(', ')}${refs.length > 8 ? ` (+${refs.length - 8} more)` : ''}`,
			]
		: []
}

function summarize(
	kind: string,
	entry: Record<string, unknown>,
): BibleEntrySummary {
	const { name, aliases } = names(entry)
	const id = String(entry.id ?? '')
	const status = typeof entry.status === 'string' ? entry.status : 'candidate'
	const base = `${kind}/${id} "${name}" [${status}]`
	const body: string[] = []
	if (aliases.length) body.push(`aliases: ${aliases.join(', ')}`)
	let text = ''
	switch (kind) {
		case 'character': {
			text = prose(entry, ['identity', 'personality', 'speech'])
			const appearance = entry.appearance as Record<string, unknown> | undefined
			if (appearance && typeof appearance.description === 'string')
				body.push(`appearance: ${appearance.description}`)
			if (
				Array.isArray(appearance?.anchorFeatures) &&
				appearance.anchorFeatures.length
			)
				body.push(`visual anchors: ${appearance.anchorFeatures.join('; ')}`)
			const keyColors = appearance?.keyColors as
				| Record<string, unknown>
				| undefined
			if (keyColors)
				body.push(
					`colors: ${['hair', 'eyes', 'clothing']
						.flatMap((key) =>
							typeof keyColors[key] === 'string'
								? [`${key} ${keyColors[key]}`]
								: [],
						)
						.join(', ')}`,
				)
			if (typeof entry.personality === 'string')
				body.push(`personality: ${entry.personality}`)
			if (typeof entry.identity === 'string')
				body.push(`identity: ${entry.identity}`)
			if (typeof entry.speech === 'string') body.push(`speech: ${entry.speech}`)
			const voice = entry.voice as
				| { samples?: { paragraphId: string; quote: string }[]; notes?: string }
				| undefined
			if (voice?.samples?.length) {
				body.push('voice samples:')
				for (const sample of voice.samples)
					body.push(`- ${sample.paragraphId}: "${inline(sample.quote, 120)}"`)
			}
			if (voice?.notes) body.push(`voice notes: ${voice.notes}`)
			if (Array.isArray(entry.costumes) && entry.costumes.length)
				body.push(
					`costumes: ${entry.costumes
						.flatMap((costume) => {
							if (!costume || typeof costume !== 'object') return []
							const { id: costumeId, description } = costume as {
								id?: unknown
								description?: unknown
							}
							return typeof costumeId === 'string'
								? [`${costumeId} (${inline(String(description ?? ''), 60)})`]
								: []
						})
						.join('; ')}`,
				)
			if (Array.isArray(entry.expressions) && entry.expressions.length)
				body.push(
					`expressions: ${entry.expressions
						.flatMap((expression) => {
							if (!expression || typeof expression !== 'object') return []
							const { id: expressionId } = expression as { id?: unknown }
							return typeof expressionId === 'string' ? [expressionId] : []
						})
						.join(', ')}`,
				)
			break
		}
		case 'location': {
			text = prose(entry, ['description'])
			if (typeof entry.description === 'string')
				body.push(`description: ${entry.description}`)
			if (Array.isArray(entry.variants) && entry.variants.length)
				body.push(
					`variants: ${entry.variants
						.flatMap((variant) => {
							if (!variant || typeof variant !== 'object') return []
							const { id: variantId, description } = variant as {
								id?: unknown
								description?: unknown
							}
							return typeof variantId === 'string'
								? [`${variantId} (${inline(String(description ?? ''), 60)})`]
								: []
						})
						.join('; ')}`,
				)
			break
		}
		case 'glossary': {
			const written = typeof entry.written === 'string' ? entry.written : ''
			const original = typeof entry.original === 'string' ? entry.original : ''
			text = prose(entry, ['note'])
			body.push(`term: ${original} → written as "${written}"`)
			if (typeof entry.category === 'string')
				body.push(`category: ${entry.category}`)
			if (typeof entry.pronunciation === 'string')
				body.push(`pronunciation: ${entry.pronunciation}`)
			if (typeof entry.note === 'string') body.push(`note: ${entry.note}`)
			break
		}
		case 'relation': {
			const from = String(entry.from ?? '')
			const to = String(entry.to ?? '')
			text = prose(entry, ['description'])
			body.push(
				`${from} → ${to}: ${typeof entry.description === 'string' ? entry.description : ''}`,
			)
			break
		}
		case 'timeline': {
			text = prose(entry, ['event'])
			body.push(
				`${typeof entry.chapterId === 'string' ? entry.chapterId : '?'}: ${typeof entry.event === 'string' ? entry.event : ''}${typeof entry.storyTime === 'string' ? ` (story time: ${entry.storyTime})` : ''}`,
			)
			break
		}
		case 'foreshadowing': {
			text = prose(entry, ['description'])
			body.push(
				`planted ${typeof entry.plantedChapter === 'string' ? entry.plantedChapter : '?'}${typeof entry.resolvedChapter === 'string' ? `, resolved ${entry.resolvedChapter}` : ', unresolved'}: ${typeof entry.description === 'string' ? entry.description : ''}`,
			)
			break
		}
		case 'style': {
			text = prose(entry, ['description', 'narration'])
			if (typeof entry.description === 'string')
				body.push(`style: ${entry.description}`)
			if (typeof entry.narration === 'string')
				body.push(`narration: ${entry.narration}`)
			break
		}
		default:
			text = ''
	}
	if (!text) text = prose(entry, ['description', 'note', 'event'])
	const changes = Array.isArray(entry.changes) ? entry.changes : []
	if (changes.length)
		body.push(
			`changes: ${changes
				.slice(0, 5)
				.flatMap((change) => {
					if (!change || typeof change !== 'object') return []
					const { chapterId, field, value } = change as {
						chapterId?: unknown
						field?: unknown
						value?: unknown
					}
					return typeof field === 'string'
						? [
								`${String(chapterId ?? '?')}: ${field} → ${inline(String(value ?? ''), 60)}`,
							]
						: []
				})
				.join('; ')}`,
		)
	if (typeof entry.conflict === 'string' && entry.conflict)
		body.push(`conflict: ${entry.conflict}`)
	body.push(...evidenceLines(entry))
	return {
		kind,
		id,
		name,
		aliases,
		status,
		text: inline(text || body.join(' '), 140),
		full: [base, ...body].join('\n'),
	}
}

const kinds = [
	'character',
	'location',
	'relation',
	'timeline',
	'foreshadowing',
	'style',
	'glossary',
] as const

export function createReadBible(): ReadBible {
	return {
		async entries(options) {
			const bible = await readBible(options.project)
			const entries: BibleEntrySummary[] = []
			for (const kind of kinds) {
				for (const entry of bible[kind] as Record<string, unknown>[])
					entries.push(summarize(kind, entry))
			}
			// Relations reference ids, not names — keep them searchable by both.
			return entries
		},
	}
}
