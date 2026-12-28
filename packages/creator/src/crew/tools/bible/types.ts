import type {
	ProjectScope,
	VolumeDigest,
	VolumeSkeleton,
} from '@novelive/format/model'
import type { BibleCollectionName } from '../../../domain/bible'
import type { CrewRole, DomainProject } from '../../../domain/project'

export interface BibleToolsContext {
	project: DomainProject
	workId: string
	volumeId: string
	sessionId: string
	role: CrewRole
}

export type BibleReadCollection = BibleCollectionName | 'outline' | 'all'

export interface BibleEntryWithProvenance<T = unknown> {
	collection: BibleCollectionName
	provenance: ProjectScope['level']
	entry: T
}

export interface BibleReadDetails {
	ok: boolean
	collection: BibleReadCollection
	entries?: BibleEntryWithProvenance[]
	total?: number
	returnedCount?: number
	hasMore?: boolean
	nextOffset?: number
	outline?: {
		volumeId: string
		skeleton?: VolumeSkeleton
		digest?: VolumeDigest
	}
	errorMessage?: string
}

export interface BibleSearchHit {
	collection: BibleCollectionName
	id: string
	provenance: ProjectScope['level']
	label: string
	summary: string
	entry: unknown
}

export interface BibleSearchDetails {
	ok: boolean
	query: string
	totalMatches?: number
	hits?: BibleSearchHit[]
	errorMessage?: string
}

export interface BibleWriteDetails {
	items?: Pick<
		BibleWriteDetails,
		'entryId' | 'ok' | 'changed' | 'workRevision' | 'errorMessage'
	>[]
	ok: boolean
	collection: BibleReadCollection
	entryId?: string
	scopeLevel?: ProjectScope['level']
	workRevision?: number
	staleAssetIds?: string[]
	proposalId?: string
	summaryText?: string
	changed?: boolean
	errorMessage?: string
}

export interface BibleResolveConflictDetails {
	ok: boolean
	scopeLevel?: ProjectScope['level']
	collection: BibleCollectionName
	entryId: string
	resolution: 'keep_existing' | 'adopt_incoming' | 'merge'
	workRevision?: number
	staleAssetIds?: string[]
	proposalId?: string
	summaryText?: string
	errorMessage?: string
}

export interface BibleToolDeps {
	resolveDisplayText: (text: string) => string
}
