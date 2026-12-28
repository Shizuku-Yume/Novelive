import {
	arr,
	int,
	lit,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import {
	characterSchema,
	characterUpdateSchema,
	foreshadowingEntrySchema,
	glossaryEntrySchema,
	locationSchema,
	relationSchema,
	styleSchema,
	timelineEntrySchema,
} from './bible'
import { entityId, open, paragraphId, version } from './metadata'

const names = obj(
	{
		name: str(),
		description: opt(str()),
		paragraphIds: opt(arr(paragraphId)),
		// Optional incremental extension: alternate surface forms unified into
		// this entity during preview merging. Older stored previews without the
		// field remain valid; absent means "no aliases recorded".
		aliases: opt(arr(str())),
	},
	open,
)
export const chapterPreviewFields = {
	summary: str(),
	characters: arr(names),
	locations: arr(names),
	timelineNotes: arr(str()),
	foreshadowingHints: arr(str()),
}
export const chapterPreviewSchema = obj(
	{
		...version,
		chapterId: entityId,
		...chapterPreviewFields,
	},
	open,
)
export const volumeDigestSchema = obj(
	{
		...version,
		volumeId: entityId,
		summary: str(),
	},
	open,
)
export const volumeSkeletonSchema = obj(
	{
		...version,
		volumeId: entityId,
		overview: str(),
		chapters: arr(
			obj(
				{
					chapterId: entityId,
					progress: str(),
					actionScenes: opt(int({ minimum: 0 })),
				},
				open,
			),
		),
	},
	open,
)
export const volumeSuggestionSchema = obj(
	{
		title: str(),
		firstChapterId: entityId,
		lastChapterId: entityId,
	},
	open,
)
export const importCheckResultSchema = obj(
	{
		title: str(),
		language: str(),
		chapterFindings: arr(obj({ chapterId: entityId, note: str() }, open)),
	},
	open,
)
export const importReportSchema = obj(
	{
		...version,
		check: opt(importCheckResultSchema),
		volumeSuggestions: arr(volumeSuggestionSchema),
	},
	open,
)
const operation = oneOf(['add', 'update', 'delete', 'none'])
const patchFields = { op: operation, observedChapter: opt(entityId) }
const otherPatchEntries = [
	obj({ kind: lit('relation'), ...patchFields, entry: relationSchema }, open),
	obj({ kind: lit('location'), ...patchFields, entry: locationSchema }, open),
	obj(
		{ kind: lit('timeline'), ...patchFields, entry: timelineEntrySchema },
		open,
	),
	obj(
		{
			kind: lit('foreshadowing'),
			...patchFields,
			entry: foreshadowingEntrySchema,
		},
		open,
	),
	obj({ kind: lit('style'), ...patchFields, entry: styleSchema }, open),
] as const
export const completeBiblePatchSchema = arr(
	union([
		obj(
			{ kind: lit('character'), ...patchFields, entry: characterSchema },
			open,
		),
		...otherPatchEntries,
	]),
)
export const biblePatchSchema = arr(
	union([
		obj(
			{
				...patchFields,
				kind: lit('character'),
				op: lit('add'),
				entry: characterSchema,
			},
			open,
		),
		obj(
			{
				...patchFields,
				kind: lit('character'),
				op: oneOf(['update', 'delete', 'none']),
				entry: characterUpdateSchema,
			},
			open,
		),
		...otherPatchEntries,
	]),
)
export const glossaryPatchSchema = arr(glossaryEntrySchema)

export const ledgerNarrativeSchema = obj(
	{
		facts: arr(
			obj({ characterId: entityId, chapterId: entityId, fact: str() }, open),
		),
		injuries: arr(obj({ characterId: entityId, description: str() }, open)),
		openThreads: arr(str()),
	},
	open,
)
export const stagePresenceSchema = obj(
	{
		character: entityId,
		costume: opt(str()),
		expression: opt(str()),
	},
	open,
)
export const stageStateSchema = obj(
	{
		background: opt(str()),
		present: arr(stagePresenceSchema),
	},
	open,
)
export const continuityLedgerSchema = obj(
	{
		...version,
		chapterId: entityId,
		stage: stageStateSchema,
		narrative: ledgerNarrativeSchema,
		// sha256 of the published chapter script (its scene files), written
		// by the stage step; production compares it against the current scene
		// files before trusting the hand-off. Absent or different → rebuilt.
		scriptDigest: opt(str()),
	},
	open,
)

export type ChapterPreview = Static<typeof chapterPreviewSchema>
export type VolumeDigest = Static<typeof volumeDigestSchema>
export type VolumeSkeleton = Static<typeof volumeSkeletonSchema>
export type VolumeSuggestion = Static<typeof volumeSuggestionSchema>
export type ImportCheckResult = Static<typeof importCheckResultSchema>
export type ImportReport = Static<typeof importReportSchema>
export type BiblePatch = Static<typeof biblePatchSchema>
export type GlossaryPatch = Static<typeof glossaryPatchSchema>
export type LedgerNarrative = Static<typeof ledgerNarrativeSchema>
export type StagePresence = Static<typeof stagePresenceSchema>
export type StageState = Static<typeof stageStateSchema>
export type ContinuityLedger = Static<typeof continuityLedgerSchema>
