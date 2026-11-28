import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, obj, opt, type Static, str } from '@earendil-works/pi-schema'
import { entityId, paragraphId } from '@novelive/format/model'
import type {
	SourceIndex,
	SourceParagraphRow,
	SourceSearchPage,
} from '../source-index/index.js'

/**
 * Read-only investigation tools for synthesis entity-card authoring
 * (spec §4.2 step 3): `search_source` and `read_source` are backed by the
 * project's SourceIndex over the work's own source paragraphs;
 * `read_preview` reads the volume's stored chapter previews.
 *
 * All three are pure lookups over immutable input data — no writes, no
 * hidden state — so stream-interruption re-sends, journal reuse, and
 * interrupted re-runs are safe. Everything the tools serve is derivable
 * from the agent input alone, which keeps input hashing honest: identical
 * inputs can never observe different tool answers.
 *
 * Tool design follows docs/agent-runtime.md §2: verb_noun names, ids-only
 * parameters, compact output with a cursor for paging, and actionable
 * errors that name the mistake instead of bare failure.
 */

const maximumParagraphsPerRead = 60
const searchLimitCap = 30
const excerptLimit = 320

/** A chapter preview snapshot in the exact stored shape (open object). */
export type PreviewSnapshot = {
	chapterId: string
	[kind: string]: unknown
}

export interface EntityCardToolInput {
	workId: string
	chapterIds: readonly string[]
	previews: readonly PreviewSnapshot[]
}

/**
 * Truncate text at a code-point boundary with an ellipsis, keeping tool
 * output compact. Excerpts exist to ground judgement, not to replace
 * `read_source`.
 */
export function excerpt(text: string, limit = excerptLimit): string {
	const points = [...text]
	if (points.length <= limit) return text
	return `${points.slice(0, limit).join('')}…`
}

const searchParameters = obj({
	query: str({
		minLength: 1,
		description:
			'Space-separated terms; a paragraph hits when it contains every term verbatim.',
	}),
	chapterIds: opt(arr(entityId, { minItems: 1 })),
	cursor: opt(str()),
})
const readParameters = obj({
	chapterId: entityId,
	from: paragraphId,
	to: paragraphId,
})
const previewParameters = obj({
	chapterId: entityId,
})

function toolText(text: string) {
	return { content: [{ type: 'text' as const, text }], details: undefined }
}

/**
 * Build the three read-only tools. `index` is the project SourceIndex;
 * `input` carries the immutable per-volume snapshot the tools serve.
 */
export function entityCardTools(
	index: SourceIndex,
	input: EntityCardToolInput,
): AgentTool<object, unknown>[] {
	const chapterSet = new Set(input.chapterIds)
	const previews = new Map(
		input.previews.map((preview) => [preview.chapterId, preview]),
	)

	const requireVolumeChapter = (chapterId: string) => {
		if (!chapterSet.has(chapterId))
			throw new Error(
				`Chapter "${chapterId}" is not part of this volume; synthesis cards cover only: ${input.chapterIds.join(', ')}`,
			)
	}

	const search: AgentTool<typeof searchParameters> = {
		name: 'search_source',
		label: 'search_source',
		description: `Substring search over the source paragraphs of this work. Use it to locate every mention of an entity by each of its surface forms (names, aliases, titles). A paragraph hits when it contains every space-separated term verbatim; latin letters fold case, CJK matches exactly. Do not use it for reading context around a hit — use read_source for that. Hits are ranked best-first; when the result carries a cursor, call again with it to page further.`,
		parameters: searchParameters,
		execute: async (_id, params: Static<typeof searchParameters>) => {
			if (params.chapterIds)
				for (const chapterId of params.chapterIds)
					requireVolumeChapter(chapterId)
			let page: SourceSearchPage
			try {
				page = index.search(input.workId, params.query, {
					...(params.chapterIds ? { chapterIds: params.chapterIds } : {}),
					limit: searchLimitCap,
					...(params.cursor ? { cursor: params.cursor } : {}),
				})
			} catch (error) {
				throw new Error(
					`search_source failed for query "${params.query}": ${error instanceof Error ? error.message : String(error)}`,
				)
			}
			if (!page.hits.length)
				return toolText(
					`No paragraphs contain every term of "${params.query}". Check the spelling against the entity's known surface forms, or try fewer/shorter terms.`,
				)
			const lines = page.hits.map(
				(hit) => `${hit.chapterId} ${hit.paragraphId}: ${hit.snippet}`,
			)
			return toolText(
				`${lines.join('\n')}${page.cursor ? `\nMore hits: call again with cursor "${page.cursor}".` : ''}`,
			)
		},
	}

	const read: AgentTool<typeof readParameters> = {
		name: 'read_source',
		label: 'read_source',
		description: `Read an inclusive range of source paragraphs of one chapter in document order. Use it to read the context around search hits and to verify exact wording before quoting. Ranges are capped at ${maximumParagraphsPerRead} paragraphs; page with consecutive calls for longer passages. Do not use it for discovery — use search_source first.`,
		parameters: readParameters,
		execute: async (_id, params: Static<typeof readParameters>) => {
			requireVolumeChapter(params.chapterId)
			let rows: SourceParagraphRow[]
			try {
				rows = index.read(
					input.workId,
					params.chapterId,
					params.from,
					params.to,
				)
			} catch (error) {
				throw new Error(
					`${error instanceof Error ? error.message : String(error)} — cite paragraph ids in the pNNNN form as they appear in search hits and previews.`,
				)
			}
			if (rows.length > maximumParagraphsPerRead)
				throw new Error(
					`Range ${params.from}–${params.to} spans ${rows.length} paragraphs; read at most ${maximumParagraphsPerRead} at a time (split it into consecutive ranges).`,
				)
			return toolText(
				rows.map((row) => `[${row.paragraphId}] ${row.text}`).join('\n\n'),
			)
		},
	}

	const preview: AgentTool<typeof previewParameters> = {
		name: 'read_preview',
		label: 'read_preview',
		description:
			'Read the stored chapter preview (the organizer’s structured reading notes: summary, characters, locations, timelineNotes, foreshadowingHints) for one chapter of this volume. Use it for plot context — what happens around the entity — rather than for exact wording; quote the source text itself via read_source, never the preview.',
		parameters: previewParameters,
		execute: async (_id, params: Static<typeof previewParameters>) => {
			requireVolumeChapter(params.chapterId)
			const stored = previews.get(params.chapterId)
			if (!stored)
				throw new Error(
					`No stored preview for chapter "${params.chapterId}". Previews exist for: ${input.previews.map((entry) => entry.chapterId).join(', ') || '(none)'}.`,
				)
			return toolText(JSON.stringify(stored))
		},
	}

	return [search, read, preview]
}
