import type { SourceCitation } from '../../../contract/source'
import type { CrewRole, DomainProject } from '../../../domain/project'

export interface SourceIndexPort {
	search(
		workId: string,
		query: string,
		options?: {
			chapterIds?: readonly string[]
			limit?: number
			cursor?: string
		},
	): {
		hits: Array<{
			chapterId: string
			paragraphId: string
			text: string
			snippet: string
			rank: number
		}>
		cursor?: string
	}
	read(
		workId: string,
		chapterId: string,
		from: string,
		to: string,
	): Array<{
		chapterId: string
		paragraphId: string
		text: string
		rank: number
	}>
	hasChapter(workId: string, chapterId: string): boolean
	chapterParagraphIds(workId: string, chapterId: string): string[]
}

export interface SourceToolsContext {
	project: DomainProject
	workId: string
	volumeId: string
	sessionId: string
	role: CrewRole
	sourceIndex?: SourceIndexPort
}

export interface SourceParagraphItem {
	citation?: SourceCitation
	id: string
	text: string
}

export interface SourceReadDetails {
	ok: boolean
	chapterId?: string
	title?: string
	targetLanguage?: string
	totalParagraphs?: number
	returnedCount?: number
	hasMore?: boolean
	nextOffset?: number
	paragraphs?: SourceParagraphItem[]
	noteCount?: number
	errorMessage?: string
	availableChapterIds?: string[]
	volumeChapterIds?: string[]
	isLastChapterInVolume?: boolean
	isLastChapterInWork?: boolean
}

export interface SourceReadNotesDetails {
	ok: boolean
	chapterId: string
	title?: string
	separateReferenceOnly: true
	totalNotes?: number
	returnedCount?: number
	hasMore?: boolean
	nextOffset?: number
	notes?: string[]
	errorMessage?: string
}

export interface SourceSearchHitItem {
	citation?: SourceCitation
	chapterId: string
	paragraphId: string
	text: string
	snippet: string
	rank: number
}

export interface SourceSearchDetails {
	ok: boolean
	query: string
	hits?: SourceSearchHitItem[]
	nextCursor?: string
	totalReturned?: number
	errorMessage?: string
}

export interface SourceEditVolumesDetails {
	ok: boolean
	action: string
	proposalId?: string
	workRevision?: number
	affectedChapterIds?: string[]
	summaryText?: string
	errorMessage?: string
}

export type IllustrationDecision = 'keep' | 'reject'
export type IllustrationCategory =
	| 'character'
	| 'location'
	| 'cg'
	| 'style'
	| 'other'

export interface IllustrationScreeningEntry {
	illustrationId: string
	visualDigest: string
	cachePath?: string
	decision: IllustrationDecision
	category?: IllustrationCategory
	targetEntityId?: string
	chapterId?: string
	note?: string
	updatedAt: number
}

export interface IllustrationListItem {
	id: string
	volumeId?: string
	chapterId?: string
	chapterTitle?: string
	paragraphId?: string
	decision: IllustrationDecision | 'pending'
	screenedBy?: 'user' | 'archivist'
	imageNumber?: number
	problem?: string
}

export interface SourceScreenIllustrationsDetails {
	ok: boolean
	action: 'list' | 'assign' | 'reject'
	targetEntityName?: string
	illustrations?: IllustrationListItem[]
	total?: number
	nextOffset?: number
	vision?: boolean
	updatedEntry?: IllustrationScreeningEntry
	proposalId?: string
	workRevision?: number
	errorMessage?: string
}
