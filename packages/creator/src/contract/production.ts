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
// 视觉设定工作台的候选来源：首批自动生成 batch；「在这张基础上改」redraw；
// EPUB 插图裁入 epub；创作者上传 upload；向导参考图 reference。
// 与工程数据库 visual_candidate.source 的 CHECK 一一对应。
const visualCandidateSource = oneOf([
	'batch',
	'redraw',
	'epub',
	'upload',
	'reference',
])

// 工作台卡标识：画风卡固定 'style'（样张组 costumeId 固定 'sample'），
// 角色卡是设定集角色 id、组按造型 id 分组。
const visualCard = obj({
	cardId: entityId,
	kind: oneOf(['style', 'character']),
	status: oneOf(['draft', 'final']),
	// 第一章主要角色（仅角色卡有意义；准备阶段按设定集写入，创作者不可改）
	firstChapter: bool(),
	finalizedAt: opt(int({ minimum: 0 })),
})

const visualVersion = obj({
	version: int({ minimum: 1 }),
	createdAt: int({ minimum: 0 }),
	note: opt(str()),
	base: opt(
		obj({
			version: int({ minimum: 1 }),
			candidateIndex: int({ minimum: 1 }),
		}),
	),
	candidates: arr(
		obj({
			candidateIndex: int({ minimum: 1 }),
			cachePath: str({ minLength: 1 }),
			source: visualCandidateSource,
		}),
		{ minItems: 1 },
	),
})

const visualGroup = obj({
	cardId: entityId,
	// 角色卡为造型 id；画风兜底样张固定 'sample'
	costumeId: entityId,
	costumeName: opt(str()),
	characterName: opt(str()),
	versions: arr(visualVersion),
	// 当前生效的候选（安装进素材登记表的那张）；未定稿时为空 = 未选
	current: opt(
		obj({
			version: int({ minimum: 1 }),
			candidateIndex: int({ minimum: 1 }),
		}),
	),
	// 本批生成失败张数（沿用 PREP-9 语义；不入库，按内存批次计）
	failed: opt(int({ minimum: 0 })),
	// 正在重画（界面禁用入口）
	drawing: opt(lit(true)),
	// 该组最近一次重画批次的失败（命令已返回成功快照后批次在后台爆炸：
	// 失败经快照透出，直到同组下一次重画启动/成功）。界面据它提示重画失败。
	error: opt(obj({ code: str(), message: str() })),
})

const visualNote = obj({
	noteId: str({ minLength: 1 }),
	cardId: entityId,
	costumeId: entityId,
	note: str(),
	createdAt: int({ minimum: 0 }),
})

// 工作台快照（取代确认点 1 的固定 3 主视觉契约）：卡列表 + 放行门 +
// 画风来源 + 每组候选版本 + 修改意见 + 主视觉。契约细节见
// .workflow/evidence/visual-direction/task06/contract.md §4。
const visualWorkbench = obj({
	cards: arr(visualCard),
	gates: obj({
		styleFinal: bool(),
		// 画风 + 第一章主要角色全部定稿；界面据它弹确认（只是提示不是闸门）
		firstChapterReady: bool(),
	}),
	style: obj({
		sourceKind: oneOf(['library', 'illustration', 'sample', 'none']),
		sourceLabel: opt(str()),
		// 自动选择的理由（界面展示）
		reason: str(),
		noReferenceImage: opt(lit(true)),
	}),
	groups: arr(visualGroup),
	notes: arr(visualNote),
	// 主视觉（画风定稿后画一张；只用于作品主色与书库封面，不决定画风）
	mainVisual: opt(
		obj({
			cachePath: str({ minLength: 1 }),
			createdAt: int({ minimum: 0 }),
		}),
	),
	mainVisualPending: opt(lit(true)),
})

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
	visual: nullable(visualWorkbench),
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
	// 视觉设定工作台：定稿一张卡（画风 'style' 或角色 id）。幂等；
	// 角色卡要求每套造型都有候选，画风未定稿时定稿角色卡报
	// visual_style_not_final。触发开工的那次定稿由调度侧启动第一章，
	// 界面据快照 gates.firstChapterReady 的变化弹确认（只是提示）。
	'production.finalizeCard': {
		input: obj({ ...work, cardId: entityId, costumeId: opt(entityId) }),
		output: productionSnapshotSchema,
	},
	// 重开一张卡回草稿。画风卡重开时全部角色卡连锁回草稿；已开工的
	// 章节与素材不撤回，只影响尚未开工的图。
	'production.reopenCard': {
		input: obj({ ...work, cardId: entityId }),
		output: productionSnapshotSchema,
	},
	// 「在这张基础上改」：以指定版本指定候选为 identity 参考，带修改意见
	// 重画 count 张，写为新版本（历史保留）。画风未定稿报
	// visual_style_not_final；画风兜底样张用 cardId 'style' +
	// costumeId 'sample'。批次落库后即返回快照，绘制完成后快照再推。
	'production.redrawCandidates': {
		input: obj({
			...work,
			cardId: entityId,
			costumeId: entityId,
			baseVersion: int({ minimum: 1 }),
			baseCandidateIndex: int({ minimum: 1 }),
			note: str({ minLength: 1 }),
			count: int({ minimum: 1, maximum: 4 }),
		}),
		output: productionSnapshotSchema,
	},
	// 恢复旧版：把该版本指定候选重新安装为生效基准（与初次采用同一条
	// 文件安装路径），不删任何历史、不新增版本。版本不存在报 invalid_config。
	'production.restoreVersion': {
		input: obj({
			...work,
			cardId: entityId,
			costumeId: entityId,
			version: int({ minimum: 1 }),
			candidateIndex: int({ minimum: 1 }),
		}),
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
