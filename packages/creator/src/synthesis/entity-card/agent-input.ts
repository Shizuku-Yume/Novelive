import type { EntityKind } from '../cluster.js'

export type CardAgentInput = {
	language: string
	volumeId: string
	entity: {
		id: string
		kind: EntityKind
		name: string
		aliases: readonly string[]
		descriptions: readonly { chapterId: string; text: string }[]
		evidence: readonly { chapterId: string; paragraphId: string }[]
		chapters: readonly string[]
	}
	existing?: {
		name: string
		aliases: readonly string[]
		description?: string
	}
	roster: readonly { id: string; kind: EntityKind; name: string }[]
	/** Volume chapters in reading order. */
	chapterIds: readonly string[]
	/** First evidence excerpts, to start the investigation. */
	seedExcerpts: readonly {
		chapterId: string
		paragraphId: string
		text: string
	}[]
	/**
	 * Every indexed paragraph of the volume, in document order. Embedding
	 * the corpus keeps verify pure (no runtime lookups) and makes the input
	 * hash honest about everything the run can observe through the tools.
	 */
	chapterParagraphs: readonly {
		chapterId: string
		paragraphs: readonly { id: string; text: string }[]
	}[]
}
