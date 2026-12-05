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

export const styleStepRecordSchema = obj(
	{ state: stepState, error: opt(str()) },
	{ open: true },
)
export type StyleStepRecord = Static<typeof styleStepRecordSchema>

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
