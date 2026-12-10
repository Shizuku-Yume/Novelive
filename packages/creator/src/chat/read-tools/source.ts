import type { AgentTool } from '@earendil-works/pi-agent-core'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import type { SourceParagraphRow } from '../../source-index'
import { evidencePage } from '../evidence-page'
import { requireChapter } from './lookup'
import type { ReadToolsOptions } from './options'
import { inline, maximumLimit } from './paging'
import { notFound, toolText } from './respond'

/* ---- search_source ---- */

export function searchSourceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		query: str({ minLength: 1 }),
		chapterId: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
		cursor: opt(str()),
	})
	return {
		name: 'search_source',
		label: 'search_source',
		description:
			'Full-text search over the complete original novel text of this work (including any omitted front-matter, character profiles, or appendices indexed as orig*). Every whitespace-separated token must appear verbatim in the paragraph. ' +
			'Use it to locate scenes, quotes, names or facts before drawing conclusions; returns paragraph ids for read_source. ' +
			'Do not use it for bible/setting content (use search_bible) or script content (use read_script).',
		parameters,
		async execute(_id, { query, chapterId, limit, cursor }) {
			if (
				chapterId !== undefined &&
				!options.sourceIndex.hasChapter(options.workId, chapterId)
			)
				await requireChapter(options, chapterId)
			const result = options.sourceIndex.search(options.workId, query, {
				...(chapterId !== undefined ? { chapterIds: [chapterId] } : {}),
				...(limit !== undefined ? { limit } : {}),
				...(cursor !== undefined ? { cursor } : {}),
			})
			if (!result.hits.length)
				return toolText(
					`No source paragraphs match ${JSON.stringify(query)}${chapterId ? ` in ${chapterId}` : ''}. Try fewer or shorter tokens; every token must appear verbatim.`,
				)
			const lines = result.hits.map(
				(hit) =>
					`- ${hit.chapterId} ${hit.paragraphId}: ${inline(hit.snippet)}`,
			)
			if (result.cursor)
				lines.push(`more results — call again with cursor "${result.cursor}"`)
			return toolText(lines.join('\n'))
		},
	}
}

/* ---- read_source ---- */

export function readSourceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: str(),
		from: str({ minLength: 1 }),
		to: str({ minLength: 1 }),
		cursor: opt(str()),
	})
	return {
		name: 'read_source',
		label: 'read_source',
		description:
			'Read an inclusive paragraph range of the original novel text, in document order (supports both arranged chapters and omitted original reference sections orig*). ' +
			'Use it after search_source gave you paragraph ids, or to read around a scene. ' +
			'Returns a revision-bound evidence handle and optional cursor; continue with the same range and cursor.',
		parameters,
		async execute(_id, { chapterId, from, to, cursor }) {
			const isIndexedOmitted = options.sourceIndex.hasChapter(
				options.workId,
				chapterId,
			)
			if (!isIndexedOmitted) await requireChapter(options, chapterId)
			let rows: SourceParagraphRow[]
			try {
				rows = options.sourceIndex.read(options.workId, chapterId, from, to)
			} catch (error) {
				if (
					error instanceof Error &&
					/not found|out of order/.test(error.message)
				) {
					const knownParagraphs = isIndexedOmitted
						? options.sourceIndex.chapterParagraphIds(options.workId, chapterId)
						: (
								await options.project.read(
									projectFiles.chapter({
										volumeId: options.volumeId,
										workId: options.workId,
										chapterId,
									}),
								)
							).paragraphIds
					throw notFound('paragraph range', `${from}–${to}`, knownParagraphs)
				}
				throw error
			}
			return evidencePage(
				'source',
				[options.workId, chapterId, from, to],
				rows.map((row) => `${row.paragraphId}: ${row.text}`).join('\n\n'),
				cursor,
			)
		},
	}
}
