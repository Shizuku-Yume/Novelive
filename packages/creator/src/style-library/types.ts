import type { Usage } from '@earendil-works/pi-ai'
import {
	arr,
	bool,
	compile,
	int,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import type { RenderImage, TextConnection } from '../models'

/**
 * 画风库数据类型（style.json 的形状）与分析步骤的上下文接口。
 * 契约文档：`.workflow/evidence/visual-direction/task04/contract.md`；
 * 枚举值与任务 01 的 styleReference schema（@novelive/format/model/bible.ts）
 * 同名同值：assetType / tags.gender / tags.age / origin 四处保持一致。
 */

export const styleAssetTypes = ['sprite', 'scene', 'cg'] as const
export const styleGenders = ['male', 'female'] as const
export const styleAges = ['child', 'teen', 'adult', 'elder'] as const
export const styleColorModes = ['color', 'mono'] as const
export const styleReferenceOrigins = ['original', 'sample'] as const
export const styleStatuses = [
	'analyzing',
	'review',
	'ready',
	'needs_attention',
] as const
export const styleReferenceModes = ['samples', 'originals'] as const
export const styleStepNames = ['classify', 'describe', 'samples'] as const
export const styleSampleSources = [
	'original',
	'converted',
	'fill',
	'adopted',
] as const
export const styleStepStates = ['pending', 'running', 'done', 'failed'] as const
export const styleSampleStatuses = [
	'pending',
	'confirmed',
	'discarded',
] as const

const assetType = oneOf(styleAssetTypes)
const gender = oneOf(styleGenders)
const age = oneOf(styleAges)
const colorMode = oneOf(styleColorModes)
const referenceOrigin = oneOf(styleReferenceOrigins)
const status = oneOf(styleStatuses)
const referenceMode = oneOf(styleReferenceModes)
const stepState = oneOf(styleStepStates)
const sampleStatus = oneOf(styleSampleStatuses)
const sampleSource = oneOf(styleSampleSources)
export const styleFigureTagsSchema = obj(
	{ gender: opt(gender), age: opt(age) },
	{ open: true },
)
export type StyleFigureTags = Static<typeof styleFigureTagsSchema>

export const styleFigureSchema = obj(
	{
		locator: str({ minLength: 1 }),
		gender,
		age,
	},
	{ open: true },
)
export type StyleFigure = Static<typeof styleFigureSchema>

export const styleFillDesignSchema = obj(
	{
		key: str({ minLength: 1 }),
		gender,
		age,
		name: str({ minLength: 1 }),
		hair: str({ minLength: 1 }),
		eyes: str({ minLength: 1 }),
		build: str({ minLength: 1 }),
		costume: str({ minLength: 1 }),
		colors: obj(
			{
				hair: str({ minLength: 1 }),
				eyes: str({ minLength: 1 }),
				clothing: str({ minLength: 1 }),
			},
			{ open: true },
		),
	},
	{ open: true },
)
export type StyleFillDesign = Static<typeof styleFillDesignSchema>

export const styleReferenceRecordSchema = obj(
	{
		id: str({ minLength: 1 }),
		// 画风目录内相对路径（originals/<refId>.<ext> 或 samples/<refId>.webp）。
		file: str({ minLength: 1 }),
		assetType,
		tags: opt(styleFigureTagsSchema),
		color: colorMode,
		origin: referenceOrigin,
		// 用户改过分类/标签/彩色标记后为 true：重跑 classify 不再覆盖。
		classificationEdited: bool(),
		// 仅原图：classify 跑完这张后为 true。
		classified: opt(bool()),
		// 仅原图：本来就是干净立绘（单人、站姿、空背景、至少到大腿、无遮挡），
		// 样本步直接原样拷贝不重画。
		cleanSprite: opt(bool()),
		// 仅原图（内部字段）：图里可转成立绘样本的主要人物列表（≤3）。
		figures: opt(arr(styleFigureSchema)),
		// 仅样本（内部字段）：稳定槽位键，断点续跑按它跳过已生成的槽位。
		slot: opt(str({ minLength: 1 })),
		sampleStatus: opt(sampleStatus),
		sampleSource: opt(sampleSource),
		sourceReferenceId: opt(str({ minLength: 1 })),
	},
	{ open: true },
)
export type StyleReferenceRecord = Static<typeof styleReferenceRecordSchema>

/**
 * 步骤失败的结构化细节（契约 §2）：一张参考图/一个出图单元一条。
 * 参考图用 1-based 上传序号（index）与条目 id（referenceId）指代；
 * 出图单元（样本/试画）用中文单元名（unit，如「样本·立绘·女性·深发色（沈梧）」/
 * 「试画·女性测试角色」）指代——绝不带内部存储路径（originals/<sha>.png
 * 之类）。message 保留底层原文供诊断，但只出现在这个结构化字段里
 * （界面在 Details 折叠里展示），不进简短中文摘要（step.error 与
 * 进度事件的 detail）。
 */
export const styleStepFailureDetailSchema = obj(
	{
		index: int({ minimum: 1 }),
		referenceId: opt(str({ minLength: 1 })),
		unit: opt(str({ minLength: 1 })),
		message: str(),
	},
	{ open: true },
)
export type StyleStepFailureDetail = Static<typeof styleStepFailureDetailSchema>

export const styleStepRecordSchema = obj(
	{
		state: stepState,
		error: opt(str()),
		details: opt(arr(styleStepFailureDetailSchema)),
	},
	{ open: true },
)
export type StyleStepRecord = Static<typeof styleStepRecordSchema>

/**
 * 步骤失败错误（契约 §2）：message 是简短中文摘要——落 step.error、
 * 发进度事件 detail，是创作者直接看到的文本，绝不内嵌内部路径与
 * 底层提供方原文。details 是结构化逐条细节（落 step.details，供界面
 * 在 Details 折叠里展示）：分类失败按 1-based 序号/条目 id 指代
 * 参考图并保留底层原文供诊断；出图失败按单元中文名指代。
 */
export class StyleStepError extends Error {
	constructor(
		message: string,
		readonly details: StyleStepFailureDetail[] | undefined = undefined,
	) {
		super(message)
		this.name = 'StyleStepError'
	}
}

/** 步骤失败落到 step.error / 进度事件 detail 的简短文本。 */
export function stepFailureSummary(error: unknown): string {
	if (error instanceof Error) return error.message
	// 命令/步骤层抛的契约错误是普通对象（{ code, message }，如
	// renderUnavailable 的 invalid_config）——不是 Error 实例，String()
	// 只会得到 "[object Object]"；message 是字符串时取它（创作者可见的
	// 中文错误都在这层），否则兜底 String()。
	if (
		typeof error === 'object' &&
		error !== null &&
		'message' in error &&
		typeof error.message === 'string'
	)
		return error.message
	return String(error)
}

/** 步骤失败的结构化细节：只有 StyleStepError 才携带。 */
export function stepFailureDetails(
	error: unknown,
): StyleStepFailureDetail[] | undefined {
	return error instanceof StyleStepError ? error.details : undefined
}

export const styleTrialSchema = obj(
	{
		id: str({ minLength: 1 }),
		assetType,
		prompt: str({ minLength: 1 }),
		characterDescription: opt(str()),
		characterReference: opt(str({ minLength: 1 })),
		file: str({ minLength: 1 }),
		// Epoch milliseconds。
		at: num(),
	},
	{ open: true },
)
export type StyleTrial = Static<typeof styleTrialSchema>

export const styleRecordSchema = obj(
	{
		id: str({ minLength: 1 }),
		name: str({ minLength: 1 }),
		// 用户写的画风描述，可空串。
		userDescription: str(),
		negativePrompts: opt(arr(str())),
		// 第 2 步生成（可在确认入库时改）的画风描述，可空串。
		generatedDescription: str(),
		status,
		referenceMode,
		// 每次确认入库 +1，从 0 开始。
		version: int({ minimum: 0 }),
		steps: obj({
			classify: styleStepRecordSchema,
			describe: styleStepRecordSchema,
			samples: styleStepRecordSchema,
		}),
		references: arr(styleReferenceRecordSchema),
		// 内部字段：补画阶段由视觉模型设计的新角色，断点续跑时复用。
		fillDesigns: opt(arr(styleFillDesignSchema)),
		// 内部字段：第 1 次转换审核未通过的意见，断点续跑直接进第 2 次重画。
		conversionPending: opt(
			arr(
				obj(
					{
						slot: str({ minLength: 1 }),
						issues: arr(str()),
					},
					{ open: true },
				),
			),
		),
		// 内部字段：重画仍未通过审核而放弃的样本槽位，续跑跳过（重设样本时清空）。
		droppedSampleSlots: opt(arr(str({ minLength: 1 }))),
		trials: arr(styleTrialSchema),
	},
	{ open: true },
)
export type StyleRecord = Static<typeof styleRecordSchema>

export const styleRecordFile = compile(styleRecordSchema)

export type ParsedStyleRecord = {
	record: StyleRecord
	migrated: boolean
	legacyTrialFiles: string[]
}

/**
 * 解析并兼容旧版 style.json：丢弃已移除的 `steps.trial` 与旧版
 * `{version, male, female}` 试画条目（保留已有样本），返回迁移标记与
 * 待删旧试画文件路径，供 store 落盘清理及启动扫描共用。
 */
export function parseStyleRecord(raw: unknown): ParsedStyleRecord | null {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
	const draft: Record<string, unknown> = { ...raw }
	let migrated = false
	const legacyTrialFiles: string[] = []
	if (
		typeof draft.steps === 'object' &&
		draft.steps !== null &&
		!Array.isArray(draft.steps) &&
		'trial' in draft.steps
	) {
		const { trial: _removed, ...restSteps } = draft.steps as Record<
			string,
			unknown
		>
		draft.steps = restSteps
		migrated = true
	}
	if (Array.isArray(draft.trials)) {
		const kept: unknown[] = []
		for (const item of draft.trials) {
			const isRecord = typeof item === 'object' && item !== null
			const hasId = isRecord && 'id' in item && typeof item.id === 'string'
			const legacy = isRecord && 'version' in item && !hasId
			if (legacy) {
				migrated = true
				if ('male' in item && typeof item.male === 'string')
					legacyTrialFiles.push(item.male)
				if ('female' in item && typeof item.female === 'string')
					legacyTrialFiles.push(item.female)
			} else {
				kept.push(item)
			}
		}
		if (migrated) draft.trials = kept
	}
	if (!styleRecordFile.check(draft)) return null
	return { record: draft, migrated, legacyTrialFiles }
}
export type StyleStatus = Static<typeof status>
export type StyleReferenceMode = Static<typeof referenceMode>
export type StyleStepName = (typeof styleStepNames)[number]
export type StyleStepState = Static<typeof stepState>
export type StyleSampleSource = (typeof styleSampleSources)[number]
/**
 * 步骤内颗粒进度：runner 转发为 styleLibrary.progress 事件。
 * imagesDone/imagesTotal 用于 samples/trial 的每张图计数。
 */
export type StepProgress = (update: {
	detail?: string
	imagesDone?: number
	imagesTotal?: number
}) => void

/**
 * 画风库用量记录：画风库不属于任何作品，用量行写应用级追加文件
 * `<dataDir>/usage-style-library.jsonl`（实现归 commands.ts，契约 §6；
 * 接口形状固定为这两个方法）。source 是模型/渲染调用底层的连接对象
 * （usageConnections 的键），让用量行带上供应商与连接名。
 */
export type UsageRecorder = {
	text(model: string, usage: Usage, source?: object): void
	image(model: string, imageCount: number, source?: object): void
}

export interface StyleLibraryStore {
	list(): Promise<StyleRecord[]>
	get(styleId: string): Promise<StyleRecord>
	create(input: {
		name: string
		userDescription?: string
		negativePrompts?: string[]
		adopted?: {
			bytes: Uint8Array
			assetType: StyleReferenceRecord['assetType']
		}[]
	}): Promise<StyleRecord>
	/**
	 * 唯一写路径：调用方改字段，store 原子落盘。per-style 串行化，
	 * 同一画风的并发命令不会写出撕裂的 style.json。
	 */
	update(
		styleId: string,
		mutate: (style: StyleRecord) => void,
	): Promise<StyleRecord>
	addReference(
		styleId: string,
		input: { fileName: string; bytes: Uint8Array },
	): Promise<StyleRecord>
	removeReference(styleId: string, referenceId: string): Promise<StyleRecord>
	addTrial(
		styleId: string,
		input: {
			trial: StyleTrial
			imageBytes: Uint8Array
			characterRefBytes?: Uint8Array
		},
	): Promise<StyleRecord>
	/** 解析画风目录内相对路径为绝对路径；越界抛 not_found。 */
	referenceFilePath(styleId: string, file: string): string
	styleDir(styleId: string): string
	/** 返回目录绝对路径；删除动作（回收站）由调用方做。 */
	remove(styleId: string): Promise<string>
}

/**
 * 分析三步共用的上下文。classify/describe 用 vision（reviewer-visual
 * 角色槽位的文本连接），samples 用 render（图片渲染句柄）与 vision（转换审核与补画设计）。
 * signal 遵循「立即停止」：abort 即中断，步骤实现把中断当控制流
 * （抛错由 runner 归为 pending 而非 failed）。
 */
export type StyleRenderReceipt = (
	clear: () => Promise<void>,
	release: () => void,
) => void

export interface StepContext {
	styleId: string
	store: StyleLibraryStore
	signal: AbortSignal
	vision: TextConnection | undefined
	render: RenderImage | undefined
	commitImageDelivery?(): Promise<void>
	progress: StepProgress
	recordUsage: UsageRecorder
}

export type StepRunner = (ctx: StepContext) => Promise<void>
