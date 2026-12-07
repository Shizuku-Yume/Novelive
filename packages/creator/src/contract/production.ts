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
	// 「改回草稿」会标为过期的已画好素材张数（重开确认对话框的计数——
	// 角色卡是它自己的立绘/差分/画了它的 CG，画风卡是全部角色卡的并集；
	// 0 时对话框走无计数文案）。快照装配时现查 asset 表，与 reopenCard
	// 实际翻的行同一查询。
	staleCount: opt(int({ minimum: 0 })),
	// 设定集角色名（角色卡才有）：卡行自身不存名字——名字在设定集里，
	// 快照装配时投影上卡，界面不必为卡名反查候选组（候选组在还没有
	// 任何候选时不存在，卡的名称不能因此消失）。
	characterName: opt(str()),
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

export const permanentFailureReasons = [
	'unsupported',
	'content_policy',
] as const
export type PermanentFailureReason = (typeof permanentFailureReasons)[number]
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
	// 永久性失败导致自动重试已放弃（模型不支持或内容审核拒绝等重试不变的失败）：
	// 重开工程与恢复探针不再自动出图，直到创作者手动重画成功或更换图片模型。
	autoRetryGivenUp: opt(
		obj({
			reason: oneOf(permanentFailureReasons),
			message: str(),
		}),
	),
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
		// 库来源画风的人类显示名（库条目的 name）；被删/读不出时省略。
		sourceLabel: opt(str()),
		// 库来源画风的画风库 id（sourceKind 'library' 时存在），界面用它
		// 链接 /styles/<styleId>。
		styleId: opt(str()),
		// sourceKind 'library' 且画风库中已不存在该条目（被删除）时为 true。
		styleMissing: opt(bool()),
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

// 角色参考图命令（任务 08 加接线）：插图裁切索引
// （source/imports/illustrations/crops/index.json，03 落地）的每张裁图；
// 「换一张」也能选其他角色的裁图（多人插图拆错时的修正入口）。裁图
// cachePath 与候选快照同一语义：可服务的缓存副本路径，界面直接喂
// resourceUrl()。references 输出与 bible.get 角色条目里的同一形状，
// 界面更新免重读。
const characterReference = obj({
	path: str(),
	description: str(),
	// 派生的结构化槽位（wire 投影层按 description 前缀推导，不落库——
	// 持久真相仍是 path+description）：UI 的槽位判定不靠中文前缀匹配。
	slot: opt(oneOf(['full', 'face'])),
})
const characterReferences = obj({ references: arr(characterReference) })
const referenceSlot = oneOf(['full', 'face'])
const characterCrop = obj({
	cropId: str({ minLength: 1 }),
	characterId: entityId,
	characterName: str(),
	slot: referenceSlot,
	illustrationId: str({ minLength: 1 }),
	illustrationLabel: str(),
	multiPerson: bool(),
	cachePath: str({ minLength: 1 }),
})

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
	// 重开一张卡回草稿。画风卡重开时全部角色卡连锁回草稿；范围内
	// 已画好的素材（角色卡：它的立绘/差分与画了它的 CG；画风卡：全部
	// 角色卡的并集）标为过期——计数逐卡在快照 visual.cards[].staleCount
	// 透出，界面在确认前据它说明「已用它画好的 N 张图会标为过期」。
	// 已开工的章节与素材文件不撤回，过期的图由创作者在过期列表里
	// 逐张保留或重画。
	'production.reopenCard': {
		input: obj({ ...work, cardId: entityId }),
		output: productionSnapshotSchema,
	},
	// 「在这张基础上改」：以指定版本指定候选为 identity 参考，带修改意见
	// 重画 count 张，写为新版本（历史保留）。画风未定稿报
	// visual_style_not_final；画风兜底样张用 cardId 'style' +
	// costumeId 'sample'。批次落库后即返回快照，绘制完成后快照再推。
	// 空组重试（W2-04：首批整组失败/崩溃后没有任何候选版本）：基底缺失时
	// 后端按首批语义起批（无 identity 参考），note 可空——后端代写默认
	// 意见；组已有版本时 note 为空仍报 invalid_config。
	'production.redrawCandidates': {
		input: obj({
			...work,
			cardId: entityId,
			costumeId: entityId,
			baseVersion: int({ minimum: 1 }),
			baseCandidateIndex: int({ minimum: 1 }),
			note: str(),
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
	// 「画几张画风样张」（spec「画风怎么定」末档的按需入口）：纯文字
	// 兜底作品的样张批次本来由准备阶段/定稿补齐两个时机自动起批——
	// 批次失败或作品在视觉工作台落地前已完成准备时，创作者在工作台
	// 手动补一批（无需修改意见的首批；带意见的迭代走 redrawCandidates）。
	// 已有真实参考图（末档不成立）或画风已定稿时报 invalid_config——
	// 定稿后调整画风走「改回草稿」。批次在飞时重复调用幂等返回快照。
	// 异步出图：命令登记批次后返回快照（样张组带 drawing 标记），
	// 绘制完成后快照再推。
	'production.drawStyleSamples': {
		input: obj({ ...work, count: opt(int({ minimum: 1, maximum: 4 })) }),
		output: productionSnapshotSchema,
	},
	// 列出插图裁切索引里的裁图（03 落地）。characterId 缺省时返回全部
	// 角色的裁图；没有任何裁切结果时 crops 为空数组（不是错误——作品
	// 可能根本没有插图或裁切失败降级）。
	'production.listCharacterCrops': {
		input: obj({ ...work, characterId: opt(entityId) }),
		output: obj({ crops: arr(characterCrop) }),
	},
	// 「换一张」：把一张裁图（可以是其他角色的——多人插图拆错的修正
	// 入口）装成该角色的全身/脸部参考。裁图文件复制进该角色的参考
	// 区（references[0] 恒为全身参考的出图契约不动它：换的是哪条槽位
	// 就替换哪条，另一条原样保留）。已定稿的角色卡报 invalid_config
	// 「已定稿，先改回草稿」。返回该角色更新后的 references（与
	// bible.get 同一形状），界面免重读。
	'production.setCharacterReference': {
		input: obj({
			...work,
			characterId: entityId,
			slot: referenceSlot,
			cropId: str({ minLength: 1 }),
		}),
		output: characterReferences,
	},
	// 删除该角色的全身/脸部参考。已定稿报 invalid_config；删除不动
	// 其他角色共享同一裁图的引用（文件只在没有任何引用时留着不动——
	// 裁图索引文件是持久真相，references 只是指针）。
	'production.removeCharacterReference': {
		input: obj({
			...work,
			characterId: entityId,
			slot: referenceSlot,
		}),
		output: characterReferences,
	},
	// 上传一张图作为该角色的全身/脸部参考：sharp 校验确实是图片，
	// 归一化复制进工程 source/references/ 区，description 标明上传。
	// 已定稿报 invalid_config。
	'production.uploadCharacterReference': {
		input: obj({
			...work,
			characterId: entityId,
			slot: referenceSlot,
			path: str({ minLength: 1 }),
		}),
		output: characterReferences,
	},
	'production.start': { input: obj(work), output: productionSnapshotSchema },
	'production.continue': { input: obj(work), output: productionSnapshotSchema },
	'production.stop': {
		// cardId+costumeId 成对提供时只中止这一组的重画批次（视觉工作台
		// 造型区的「停止」），不动队列、准备与其他出图任务；都缺省时是
		// 全作品立即停止（语义不变）。只给一个属于调用方错误，schema 层
		// 就拒掉——成对是组 key（cardId/costumeId）的完整形状。
		input: union([
			obj(work),
			obj({ ...work, cardId: entityId, costumeId: entityId }),
		]),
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
