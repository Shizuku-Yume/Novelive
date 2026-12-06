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
import type { TextConnection } from '../models/text'
import type { RenderImage } from '../pipeline/art/production'
import type { StyleLibraryStore } from './store'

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
export const styleStepNames = [
	'classify',
	'describe',
	'samples',
	'trial',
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

export const styleFigureTagsSchema = obj(
	{ gender: opt(gender), age: opt(age) },
	{ open: true },
)
export type StyleFigureTags = Static<typeof styleFigureTagsSchema>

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
		// 仅 origin=sample 的条目有；原图条目没有此字段。
		// classify 跑完这张后为 true：中断或失败的分析重跑时跳过已分类的图，
		// 只补没分类的（用户改分类置 classificationEdited，与此独立）。
		classified: opt(bool()),
		// 仅 origin=sample 的条目有：生成它的样本槽位键（samples.ts 的
		// slot plan，如 sprite-female-dark / scene-classroom），断点续跑
		// 按它跳过已生成的槽位。
		slot: opt(str({ minLength: 1 })),
		sampleStatus: opt(sampleStatus),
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
		version: int({ minimum: 1 }),
		male: str({ minLength: 1 }),
		female: str({ minLength: 1 }),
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
			trial: styleStepRecordSchema,
		}),
		references: arr(styleReferenceRecordSchema),
		trials: arr(styleTrialSchema),
	},
	{ open: true },
)
export type StyleRecord = Static<typeof styleRecordSchema>

export const styleRecordFile = compile(styleRecordSchema)

export type StyleStatus = Static<typeof status>
export type StyleReferenceMode = Static<typeof referenceMode>
export type StyleStepName = (typeof styleStepNames)[number]
export type StyleStepState = Static<typeof stepState>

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
	image(
		model: string,
		imageCount: number,
		costUsd?: number | null,
		source?: object,
	): void
}

/**
 * 分析四步共用的上下文。classify/describe 用 vision（reviewer-visual
 * 角色槽位的文本连接），samples/trial 用 render（图片渲染句柄）。
 * signal 遵循「立即停止」：abort 即中断，步骤实现把中断当控制流
 * （抛错由 runner 归为 pending 而非 failed）。
 */
export interface StepContext {
	styleId: string
	store: StyleLibraryStore
	signal: AbortSignal
	vision: TextConnection | undefined
	render: RenderImage | undefined
	progress: StepProgress
	recordUsage: UsageRecorder
}

export type StepRunner = (ctx: StepContext) => Promise<void>
