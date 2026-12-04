import {
	arr,
	bool,
	compile,
	int,
	lit,
	map,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import {
	assetId,
	assetRegistrySchema,
	chapterSchema,
	chapterStepSchema,
	customMarksSchema,
	entityId,
	productionStatusSchema,
	workId,
	workPhaseSchema,
} from '@novelive/format/model'
import { issueKinds } from './errors'
import { productionQueueSchema } from './queue'

/**
 * The production chapter failure. `kind` is machine-readable; the optional
 * `detail` is raw developer-facing text for the details disclosure only.
 * Placeholder issues carry the affected image `count`.
 */
export const issueSchema = obj({
	kind: oneOf(issueKinds),
	detail: opt(str()),
	count: opt(int({ minimum: 1 })),
})

// The wire shape widens @novelive/format's chapterProductionSchema, whose
// `issue` stays a free-form string for work-package internals.
const chapterFields = {
	chapterId: entityId,
	issue: opt(issueSchema),
	priority: bool(),
}
export const productionChapterSchema = union([
	obj({ ...chapterFields, status: lit('waiting') }),
	obj({
		...chapterFields,
		status: lit('producing'),
		step: chapterStepSchema,
		// Real per-image counts while drawing; absent for single-run steps.
		imagesDone: opt(int({ minimum: 0 })),
		imagesTotal: opt(int({ minimum: 0 })),
	}),
	obj({ ...chapterFields, status: lit('published') }),
])
export type ProductionChapter = Static<typeof productionChapterSchema>

const work = { workId }
const chapter = { ...work, chapterId: entityId }
const candidateSchema = obj({
	id: entityId,
	cachePath: str({ minLength: 1 }),
})
const visualChoices = {
	mainVisualId: entityId,
	characters: arr(
		obj({
			characterId: entityId,
			costumeId: entityId,
			candidateId: entityId,
		}),
	),
	supplementalIds: arr(entityId, { maxItems: 2, uniqueItems: true }),
}

/**
 * Real cumulative spend of one preparation stage, read out of the `usage`
 * table keyed by the stage's usage phase; `referenceCostUsd` is null when no
 * row was priced.
 */
export const preparationSpendSchema = obj({
	inputTokens: int({ minimum: 0 }),
	outputTokens: int({ minimum: 0 }),
	images: int({ minimum: 0 }),
	referenceCostUsd: nullable(num({ minimum: 0 })),
})
export type PreparationSpend = Static<typeof preparationSpendSchema>

/**
 * One ordered preparation stage. `done`/`total` count real units: chapters
 * for preview, synthesis runs for synthesis, illustrations for screening,
 * image jobs for candidates. `currentLabel` names the unit in flight.
 */
export const preparationStageSchema = obj({
	id: oneOf(['preview', 'synthesis', 'screening', 'candidates']),
	status: oneOf(['pending', 'running', 'done', 'failed', 'skipped']),
	done: int({ minimum: 0 }),
	total: int({ minimum: 0 }),
	currentLabel: opt(str()),
	failures: int({ minimum: 0 }),
	startedAt: opt(int({ minimum: 0 })),
	endedAt: opt(int({ minimum: 0 })),
	spend: preparationSpendSchema,
})
export type PreparationStage = Static<typeof preparationStageSchema>

// Persisted per-work preparation state machine (project.db
// `preparation_state`); idle is implicit in the field's absence.
export const preparationSnapshotSchema = obj({
	status: oneOf(['running', 'stopped', 'failed', 'blocked', 'done']),
	stages: arr(preparationStageSchema),
	stopReason: opt(oneOf(['user', 'crashed'])),
	failedStage: opt(oneOf(['preview', 'synthesis', 'screening', 'candidates'])),
	error: opt(obj({ code: str(), message: str() })),
	blocked: opt(
		obj({
			kind: oneOf(['earlier-volume', 'visual-owner']),
			workId: entityId,
			volumeId: opt(entityId),
			label: opt(str()),
		}),
	),
	updatedAt: int({ minimum: 0 }),
})
export type PreparationSnapshot = Static<typeof preparationSnapshotSchema>

/**
 * Work-level cumulative spend (COST-1): every usage row of the work —
 * preparation AND chapter write/review/stage/draw — summed without time
 * windows. Preparation keeps its per-stage split in the stage rows; this
 * total is the one honest 已花费 number for the whole work.
 */
export const workSpendSchema = preparationSpendSchema
export type WorkSpend = Static<typeof workSpendSchema>

export const productionSnapshotSchema = obj({
	...work,
	exportTarget: opt(
		obj({ projectRoot: str({ minLength: 1 }), volumeId: entityId }),
	),
	title: opt(str()),
	summary: opt(str()),
	chapterTitles: opt(map(str())),
	phase: workPhaseSchema,
	status: productionStatusSchema,
	chapters: arr(productionChapterSchema),
	blockedChapterId: opt(entityId),
	visual: nullable(
		obj({
			mainVisuals: arr(candidateSchema, { minItems: 3, maxItems: 3 }),
			mattingUnavailable: opt(lit(true)),
			characters: arr(
				obj({
					characterId: entityId,
					costumeId: entityId,
					characterName: opt(str()),
					costumeName: opt(str()),
					candidates: arr(candidateSchema, { minItems: 1 }),
					// Costume candidates that failed to generate (missing choices);
					// zero/absent when every candidate succeeded (PREP-9).
					failed: opt(int({ minimum: 0 })),
				}),
			),
			supplemental: arr(candidateSchema),
			// Main-visual candidates that failed to generate; surfaced so the
			// creator knows they are seeing fewer than the promised three.
			failedMainVisuals: opt(int({ minimum: 0 })),
			importedIllustrations: opt(
				obj({
					fallback: bool(),
					// Why screening failed or partially failed; shown in the banner.
					error: opt(str()),
					recommended: arr(entityId),
					selected: arr(entityId),
					candidates: arr(candidateSchema),
				}),
			),
		}),
	),
	attention: opt(
		arr(
			obj({
				assetId,
				kind: oneOf(['character', 'location', 'cg']),
				issue: str(),
				candidates: arr(candidateSchema, { minItems: 1 }),
			}),
		),
	),
	// Work-level cumulative spend across every usage row (preparation and
	// chapter production alike), re-summed on every emission — never
	// windowed, so it survives restarts and never under-reports.
	spend: preparationSpendSchema,
	// Background volume preparation (previews, synthesis, screening, visual
	// candidates); absent when idle (never started) or long past done.
	preparation: opt(preparationSnapshotSchema),
})

const playerChaptersSchema = arr(
	obj({
		chapterId: entityId,
		title: str(),
		published: bool(),
		progress: str(),
	}),
)

export const productionCommands = {
	'production.getQueue': { input: obj({}), output: productionQueueSchema },
	'production.moveQueueWork': {
		input: obj({ workId, direction: union([lit(-1), lit(1)]) }),
		output: productionQueueSchema,
	},
	'production.playerStatus': {
		input: obj({ ...work, directory: opt(str({ minLength: 1 })) }),
		output: obj({ chapters: playerChaptersSchema }),
	},
	'production.playerChapter': {
		input: obj({
			...work,
			directory: opt(str({ minLength: 1 })),
			chapterId: opt(entityId),
		}),
		output: obj({
			linked: bool(),
			chapters: playerChaptersSchema,
			script: str(),
			chapter: chapterSchema,
			registry: assetRegistrySchema,
			speakers: arr(entityId, { uniqueItems: true }),
			speakerNames: map(str()),
			customMarks: customMarksSchema,
		}),
	},
	'production.get': { input: obj(work), output: productionSnapshotSchema },
	'production.resolveAsset': {
		input: obj({ ...work, assetId }),
		output: nullable(obj({ cachePath: str({ minLength: 1 }) })),
	},
	'production.confirmVisual': {
		input: obj({ ...work, ...visualChoices }),
		output: productionSnapshotSchema,
	},
	'production.start': { input: obj(work), output: productionSnapshotSchema },
	'production.continue': { input: obj(work), output: productionSnapshotSchema },
	'production.stop': {
		input: obj(work),
		output: obj({
			...work,
			mode: lit('immediate'),
			cancelledQueued: int({ minimum: 0 }),
			abortedRunning: int({ minimum: 0 }),
			preparationStopped: bool(),
		}),
	},
	'production.redoChapter': {
		input: obj(chapter),
		output: productionSnapshotSchema,
	},
	'production.unprioritizeChapter': {
		input: obj(chapter),
		output: productionSnapshotSchema,
	},
	// Regenerate visual candidates at confirm point 1. `candidateId` redraws
	// one disliked/failed candidate in place; omitting it redraws the whole
	// costume (`characterId`+`costumeId`) or — both absent — the main visuals.
	// Journal reuse keeps still-valid candidates untouched (GATE-2, PREP-9).
	'production.regenerateCandidates': {
		input: obj({
			...work,
			characterId: opt(entityId),
			costumeId: opt(entityId),
			candidateId: opt(entityId),
			mainVisual: opt(bool()),
		}),
		output: productionSnapshotSchema,
	},
	'production.prioritizeChapter': {
		input: obj(chapter),
		output: productionSnapshotSchema,
	},
	'production.pickAssetCandidate': {
		input: obj({ ...work, assetId, candidateId: str({ minLength: 1 }) }),
		output: productionSnapshotSchema,
	},
	'production.retryChapter': {
		input: obj(chapter),
		output: productionSnapshotSchema,
	},
	// 保留一张过期图片：创作者确认它继续可用，状态回到已画。
	// scope 'cascade' 时连带同一角色的表情差分/地点变体一起保留；
	// 返回所有被保留的素材 ID。
	'production.keepStaleAsset': {
		input: obj({
			...work,
			assetId,
			scope: oneOf(['asset', 'cascade']),
		}),
		output: obj({ assetIds: arr(str(), { minItems: 1 }) }),
	},
}

export const productionSnapshotEventSchema = obj({
	type: lit('production.snapshot'),
	payload: productionSnapshotSchema,
})

export const productionSnapshotEvent = compile(productionSnapshotEventSchema)
export const productionQueueEventSchema = obj({
	type: lit('production.queue'),
	payload: productionQueueSchema,
})
export const productionQueueEvent = compile(productionQueueEventSchema)
export const productionChapterRecordEventSchema = obj({
	type: lit('production.chapterRecord'),
	payload: obj({
		...chapter,
		step: chapterStepSchema,
		status: oneOf(['running', 'done', 'failed', 'cancelled']),
		errorKind: opt(oneOf(issueKinds)),
		detail: opt(str()),
		/**
		 * 步骤级运行身份（IPC-09）：写/审稿/演出事件的 runId 是 journal 里
		 * 该次步骤尝试全部模型调用的 workflow_id（同时是 run_step.step_id）——
		 * agentTrace.workflow 的章节执行（chapter:<chapterId>:<workflowId>）
		 * 按同一身份聚合，运行记录页据此把 journal 持久记录与实时/缓冲事件
		 * 对齐。出图步骤在 journal 没有章节归属、没有对应身份，runId 缺省。
		 */
		runId: opt(str()),
	}),
})
export const productionChapterRecordEvent = compile(
	productionChapterRecordEventSchema,
)

export type ProductionSnapshot = Static<typeof productionSnapshotSchema>
export type ProductionSnapshotEvent = Static<
	typeof productionSnapshotEventSchema
>
