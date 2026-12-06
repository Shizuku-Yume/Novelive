import type { BiblePatch } from '@novelive/format/model'
import type { EntityKind, EntitySeed } from '../cluster.js'
import type { PreviewSnapshot } from '../entity-card-tools.js'

/** One entity referenceable as a relation target. */
export type RosterEntry = {
	id: string
	kind: EntityKind
	name: string
	/** Volume chapters where this entity appears (used to scope per-card rosters). */
	chapters?: readonly string[]
}

/** An entity already in the bible: update-op cards and fact preservation. */
export type ExistingEntity = {
	id: string
	kind: EntityKind
	name: string
	aliases?: string[]
	description?: string
	major?: boolean
	status?: 'candidate' | 'confirmed'
	firstSeenChapter?: string
}

/** Paragraph ids per volume chapter, in document order. */
export type ChapterParagraphIds = {
	chapterId: string
	paragraphIds: readonly string[]
}

export interface EntityCardInput {
	language: string
	workId: string
	volumeId: string
	/** The volume's chapters in reading order. */
	chapterIds: readonly string[]
	/** Paragraph ids per chapter (from chapter.json), in document order. */
	paragraphIds: readonly ChapterParagraphIds[]
	/** Entity seeds from steps 1–2 (`clusterSeed` output). */
	entities: readonly EntitySeed[]
	/** Stored chapter previews of the volume. */
	previews: readonly PreviewSnapshot[]
	/**
	 * Every referenceable entity id: this volume's seeds plus existing bible
	 * entries. Relation targets are verified against this roster.
	 */
	roster: readonly RosterEntry[]
	/**
	 * Entities already in the bible: their cards are written as `update` ops
	 * and their current descriptions are shown to the model so confirmed
	 * facts are preserved.
	 */
	existingEntities?: readonly ExistingEntity[]
	/**
	 * Illustration crops per character id (spec「插图人物参考」): paths of
	 * the character's kept full-body and face crop, resolved by the caller
	 * from the persisted crop index. Characters absent here author their
	 * card exactly as before (text only).
	 */
	crops?: Readonly<Record<string, { fullBody?: string; face?: string }>>
}

export type EntityCardFailure = {
	entityId: string
	kind: EntityKind
	status: 'escalated' | 'policy_blocked' | 'configuration' | 'error'
	reason: string
	runId?: string
}

export type EntityCardEntry = {
	entityId: string
	kind: EntityKind
	/**
	 * One patch item for the entity entry itself (`add` for new ids,
	 * `update` for existing bible ids) plus one item per authored relation
	 * whose target resolves to a roster id. Relation ids are deterministic
	 * (`rel-<entityId>-<n>`); volume synthesis assembly deduplicates
	 * duplicate and reciprocal ties across cards.
	 */
	patch: BiblePatch
	runId: string
	partial: boolean
	unresolved: { pointer: string; reason: string }[]
}

export type EntityCardResult = {
	entries: EntityCardEntry[]
	failures: EntityCardFailure[]
}
