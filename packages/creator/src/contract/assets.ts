import {
	arr,
	bool,
	compile,
	int,
	lit,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import {
	assetRegistrySchema,
	characterSchema,
	costumeFacingSchema,
	entityId,
	foreshadowingEntrySchema,
	glossaryEntrySchema,
	locationSchema,
	relationSchema,
	styleSchema,
	timelineEntrySchema,
	workId,
} from '@novelive/format/model'
import {
	crewItemSchema,
	gatePartSchema,
	illustratedSourceSchema,
} from './items'
import { outlineBaseSchema, outlineSelectionSchema } from './outline'
import { publicationSchema } from './publication'
import { crewQueueSnapshotSchema } from './queue'
import { contentRefSchema, nonEmptyId, uiCardFieldSchema } from './refs'
import { bibleCitationSchema } from './source-commands'

// 画布与设定集资产分片：canvas 快照、资产版本、bible 资产 DTO 与命令。

export const canvasKindSchema = oneOf([
	'outline',
	'illustrations',
	'bible',
	'visual_finalize',
])
export type CanvasKindDto = Static<typeof canvasKindSchema>

export const canvasItemSchema = obj({
	itemId: nonEmptyId,
	kind: str(),
	title: str(),
	subtitle: opt(str()),
	status: oneOf([
		'draft',
		'ready',
		'pending',
		'approved',
		'rejected',
		'stale',
		'needs_attention',
	]),
	selected: opt(bool()),
	cachePath: opt(str()),
	attachmentUrl: opt(str()),
	assetId: opt(str()),
	chapterId: opt(entityId),
	seq: opt(int({ minimum: 1 })),
	revision: opt(int({ minimum: 0 })),
	meta: opt(arr(uiCardFieldSchema)),
})
export type CanvasItemDto = Static<typeof canvasItemSchema>

export const canvasSnapshotSchema = obj({
	workId,
	kind: canvasKindSchema,
	confirmed: bool(),
	title: str(),
	summary: opt(str()),
	items: arr(canvasItemSchema),
	gateId: opt(nonEmptyId),
	planRevision: opt(nonEmptyId),
	requiredParts: opt(arr(gatePartSchema)),
	activePart: opt(gatePartSchema),
	draft: opt(nullable(outlineSelectionSchema)),
	total: opt(int()),
	nextCursor: opt(nullable(str())),
	baseRevisions: opt(arr(outlineBaseSchema)),
	illustrations: opt(arr(illustratedSourceSchema)),
})
export type CanvasSnapshotDto = Static<typeof canvasSnapshotSchema>

const assetCandidateSchema = obj({
	candidateId: nonEmptyId,
	targetRevision: int({ minimum: 0 }),
	styleRef: nullable(contentRefSchema),
	baseRef: nullable(contentRefSchema),
	state: oneOf(['pending', 'adopted', 'rejected']),
	reason: opt(str()),
	number: int({ minimum: 1 }),
	cachePath: opt(str()),
})
export type AssetCandidateDto = Static<typeof assetCandidateSchema>

const assetCandidateGroupSchema = obj({
	groupId: nonEmptyId,
	workId,
	state: oneOf(['pending', 'closed']),
	targets: arr(
		obj({
			assetId: nonEmptyId,
			decision: oneOf(['pending', 'adopted', 'abandoned']),
			candidates: arr(assetCandidateSchema),
		}),
	),
})

const referenceInfo = {
	referenceKind: opt(oneOf(['full_body', 'face', 'other'])),
	note: opt(str()),
}
const assetReferenceSchema = obj({
	...referenceInfo,
	referenceId: nonEmptyId,
	filename: nonEmptyId,
	cachePath: opt(str()),
})

export const bibleAssetSchema = obj({
	pendingCount: opt(int()),
	exception: opt(str()),
	/** 登记素材时起的短名，如「王都巷弄·白日」。 */
	name: opt(str()),
	assetId: nonEmptyId,
	workId,
	kind: oneOf([
		'character',
		'location',
		'cg',
		'expression',
		'variant',
		'style',
		'illustration',
	]),
	scopeLevel: oneOf(['series', 'volume', 'work']),
	scopeId: nonEmptyId,
	baseAssetId: nullable(str()),
	filePath: nonEmptyId,
	cachePath: opt(str()),
	status: oneOf([
		'drawn',
		'pending',
		'placeholder',
		'stale',
		'needs_attention',
	]),
	currentContent: nullable(contentRefSchema),
	revision: int({ minimum: 0 }),
	provenance: opt(oneOf(['series', 'volume', 'work'])),
	depicts: opt(
		nullable(
			obj({
				characters: opt(arr(str())),
				location: opt(str()),
			}),
		),
	),
	updatedAt: int({ minimum: 0 }),
})
export type BibleAssetDto = Static<typeof bibleAssetSchema>

// --- Asset Events ---

const attemptStatus = oneOf([
	'queued',
	'painting',
	'inspecting',
	'failed',
	'unknown',
	'interrupted',
	'candidate',
	'adopted',
	'superseded',
	'placeholder',
	'skipped',
])
export type AttemptStatus = Static<typeof attemptStatus>
const resolutionChoice = oneOf([
	'same',
	'rephrase',
	'change_visual',
	'candidate',
	'upload',
	'placeholder',
	'skip',
])
export type ResolutionChoice = Static<typeof resolutionChoice>
const failure = {
	workId,
	itemId: nonEmptyId,
	assetId: nonEmptyId,
	failedAttemptId: nonEmptyId,
	expectedRevision: int({ minimum: 0 }),
}
const binding = obj(failure)
export type FailureBinding = Static<typeof binding>
const receipt = {
	choice: resolutionChoice,
	claimId: nonEmptyId,
	attemptId: nonEmptyId,
	taskId: nonEmptyId,
	status: attemptStatus,
	failedAttemptId: nonEmptyId,
	itemId: nonEmptyId,
	assetId: nonEmptyId,
}
const local = {
	input: binding,
	output: obj({
		receipt: obj(receipt),
		affectedChapterIds: arr(nonEmptyId),
		publication: nullable(publicationSchema),
		publications: arr(publicationSchema),
		missingRefs: arr(nonEmptyId),
	}),
}
export const attemptCommands = {
	'workflow.asset.retry': {
		input: obj({
			...failure,
			mode: oneOf(['same', 'rephrase']),
			instruction: opt(str()),
		}),
		output: obj({ ...receipt, queue: crewQueueSnapshotSchema }),
	},
	'workflow.asset.adoptCandidate': {
		input: obj({ ...failure, candidateId: nonEmptyId, groupId: nonEmptyId }),
		output: local.output,
	},
	'workflow.asset.replaceUpload': {
		input: obj({ ...failure, dataBase64: nonEmptyId, note: opt(str()) }),
		output: local.output,
	},
	'workflow.asset.skip': local,
	'workflow.asset.usePlaceholder': local,
	'workflow.asset.proposeVisual': {
		input: obj({ ...failure, instruction: nonEmptyId }),
		output: obj({
			item: crewItemSchema,
			proposalId: nonEmptyId,
			assetId: nonEmptyId,
			failedAttemptId: nonEmptyId,
			previousVisual: str(),
			proposedVisual: nonEmptyId,
			reason: str(),
			planRevision: nonEmptyId,
		}),
	},
}
export const assetChangedEventSchema = obj({
	type: lit('asset.changed'),
	payload: obj({
		workId,
		assetId: nonEmptyId,
		revision: int({ minimum: 0 }),
		kind: oneOf([
			'character',
			'location',
			'cg',
			'expression',
			'variant',
			'style',
			'illustration',
		]),
		activeRef: opt(contentRefSchema),
		chapterIds: opt(arr(nonEmptyId)),
		reason: oneOf(['painted', 'uploaded', 'adopted', 'placeholder', 'stale']),
		cachePath: opt(str()),
	}),
})
export type AssetChangedEvent = Static<typeof assetChangedEventSchema>
export const assetChangedEvent = compile(assetChangedEventSchema)

export const assetEventSchemas = {
	'asset.changed': assetChangedEventSchema,
	'asset.candidatesChanged': obj({
		type: lit('asset.candidatesChanged'),
		payload: obj({
			workId,
			assetId: nonEmptyId,
			candidateId: nonEmptyId,
			groupId: nonEmptyId,
			sessionId: nonEmptyId,
			itemId: opt(nonEmptyId),
		}),
	}),
	'workflow.assetChanged': obj({
		type: lit('workflow.assetChanged'),
		payload: obj({
			workId,
			taskId: nonEmptyId,
			attemptId: nonEmptyId,
			status: attemptStatus,
			assetId: nonEmptyId,
			affectedChapterIds: arr(nonEmptyId),
			itemId: nonEmptyId,
			sessionId: opt(nonEmptyId),
		}),
	}),
} as const satisfies Record<string, Schema>

const bibleDomain = oneOf([
	'all',
	'assets',
	'conflict',
	'world',
	'character',
	'location',
	'cg',
	'expression',
	'variant',
	'style',
	'illustration',
	'relation',
	'foreshadowing',
	'timeline',
	'glossary',
])
const bibleScope = {
	volumeId: opt(entityId),
	throughChapterId: opt(entityId),
	domain: opt(bibleDomain),
	objectId: opt(nonEmptyId),
}
const pageOptions = {
	cursor: opt(nonEmptyId),
	limit: opt(int({ minimum: 1, maximum: 200 })),
}
export const bibleAssetsListOutputSchema = obj({
	nextCursor: nullable(str()),
	outline: opt(
		obj({
			overview: str(),
			chapters: arr(obj({ chapterId: entityId, progress: str() })),
		}),
	),
	conflicts: arr(obj({ domain: str(), id: str(), reason: str() })),
	citations: opt(arr(bibleCitationSchema)),
	workId,
	volumeId: entityId,
	bible: obj({
		character: arr(characterSchema),
		location: arr(locationSchema),
		relation: arr(relationSchema),
		timeline: arr(timelineEntrySchema),
		foreshadowing: arr(foreshadowingEntrySchema),
		style: arr(styleSchema),
		glossary: arr(glossaryEntrySchema),
	}),
	provenance: obj({
		character: map(oneOf(['series', 'volume', 'work'])),
		location: map(oneOf(['series', 'volume', 'work'])),
		relation: map(oneOf(['series', 'volume', 'work'])),
		timeline: map(oneOf(['series', 'volume', 'work'])),
		foreshadowing: map(oneOf(['series', 'volume', 'work'])),
		style: map(oneOf(['series', 'volume', 'work'])),
		glossary: map(oneOf(['series', 'volume', 'work'])),
	}),
	assets: arr(bibleAssetSchema),
	registry: assetRegistrySchema,
	registryProvenance: map(oneOf(['series', 'volume', 'work'])),
})
export type BibleAssetsListOutput = Static<typeof bibleAssetsListOutputSchema>

// --- Canvas / Bible Assets Commands ---

export const canvasCommands = {
	'canvas.get': {
		input: obj({
			workId,
			kind: opt(canvasKindSchema),
			itemId: opt(nonEmptyId),
			partId: opt(nonEmptyId),
			cursor: opt(nonEmptyId),
			limit: opt(int({ minimum: 1 })),
		}),
		output: canvasSnapshotSchema,
	},
}

// 成功写入仍携带正式图；若已由别的操作认领，可能尚未产图，只能返回真实回执。
const failureContext = {
	itemId: opt(failure.itemId),
	failedAttemptId: opt(failure.failedAttemptId),
	expectedRevision: opt(failure.expectedRevision),
}
const formalAssetWriteOutputSchema = union([
	obj({
		receipt: opt(obj(receipt)),
		asset: bibleAssetSchema,
		currentContent: contentRefSchema,
		staleDependentAssetIds: arr(str()),
	}),
	obj({ receipt: obj(receipt) }),
])

export const bibleAssetsCommands = {
	'bibleAssets.setCostumeFacing': {
		input: obj({
			workId,
			volumeId: entityId,
			facing: costumeFacingSchema,
			field: opt(oneOf(['direction', 'asymmetric'])),
		}),
		output: obj({ changed: bool() }),
	},
	'bibleAssets.list': {
		input: obj({
			workId,
			...bibleScope,
			...pageOptions,
			query: opt(str()),
			filter: opt(oneOf(['all', 'stale', 'placeholder', 'needs_attention'])),
		}),
		output: bibleAssetsListOutputSchema,
	},
	'bibleAssets.get': {
		input: obj({
			workId,
			assetId: opt(nonEmptyId),
			...bibleScope,
			...pageOptions,
		}),
		output: obj({
			asset: nullable(bibleAssetSchema),
			references: arr(assetReferenceSchema),
			candidateGroupIds: arr(nonEmptyId),
			nextCursor: nullable(str()),
			uses: arr(
				obj({
					chapterId: entityId,
					sceneId: str(),
					usage: str(),
					chapterRevision: int(),
				}),
			),
			variants: arr(bibleAssetSchema),
			relations: arr(relationSchema),
			details: opt(bibleAssetsListOutputSchema),
		}),
	},
	'bibleAssets.candidates': {
		input: obj({
			workId,
			assetId: nonEmptyId,
			groupId: nonEmptyId,
			...pageOptions,
		}),
		output: obj({
			workId,
			assetId: nonEmptyId,
			groupId: nonEmptyId,
			candidates: arr(assetCandidateSchema),
			nextCursor: nullable(str()),
		}),
	},
	'bibleAssets.replaceUpload': {
		input: obj({
			...failureContext,
			anchorId: opt(nonEmptyId),
			workId,
			assetId: nonEmptyId,
			targetRevision: int({ minimum: 0 }),
			kind: opt(
				oneOf([
					'character',
					'location',
					'cg',
					'expression',
					'variant',
					'style',
					'illustration',
				]),
			),
			filename: opt(str({ minLength: 1 })),
			dataBase64: str({ minLength: 1 }),
			note: opt(str()),
		}),
		output: formalAssetWriteOutputSchema,
	},
	'bibleAssets.uploadReference': {
		input: obj({
			...referenceInfo,
			workId,
			assetId: nonEmptyId,
			filename: nonEmptyId,
			targetRevision: int({ minimum: 0 }),
			dataBase64: nonEmptyId,
		}),
		output: obj({ reference: assetReferenceSchema }),
	},
	'bibleAssets.listReferences': {
		input: obj({ workId, assetId: nonEmptyId }),
		output: obj({ references: arr(assetReferenceSchema) }),
	},
	'bibleAssets.candidateGroup': {
		input: obj({ workId, groupId: nonEmptyId }),
		output: assetCandidateGroupSchema,
	},
	'bibleAssets.adoptCandidate': {
		input: obj({
			...failureContext,
			workId,
			assetId: nonEmptyId,
			candidateId: nonEmptyId,
			targetRevision: int({ minimum: 0 }),
		}),
		output: formalAssetWriteOutputSchema,
	},
	'bibleAssets.abandonCandidate': {
		input: obj({ workId, groupId: nonEmptyId, assetId: nonEmptyId }),
		output: assetCandidateGroupSchema,
	},
	'bibleAssets.rejectCandidate': {
		input: obj({
			workId,
			assetId: nonEmptyId,
			candidateId: nonEmptyId,
			reason: opt(str()),
		}),
		output: assetCandidateSchema,
	},
}
