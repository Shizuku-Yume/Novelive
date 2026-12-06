import { createHash } from 'node:crypto'
import type { EntityKind } from '../cluster.js'

/** sha256 of empty input: the pin for a crop the entity does not have. */
export const emptyCropSha = createHash('sha256').digest('hex')

/**
 * Crop image pins embedded in the run input (spec「插图人物参考」). The sha
 * of the actual bytes keeps the journal input hash honest about what the
 * vision model saw; entities without crops pin the empty hash so their
 * input shape never changes (their cards behave exactly as before).
 */
export type CropPins = {
	fullBody: { path: string; sha256: string }
	face: { path: string; sha256: string }
}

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
	/**
	 * Illustration crops this character may be authored from: full-body and
	 * face reference pins. Absent for locations and characters without
	 * crops; present keys always pin the bytes the vision run will see.
	 */
	crops?: CropPins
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
