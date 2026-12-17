import {
	arr,
	bool,
	compile,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
} from '@earendil-works/pi-schema'

/**
 * 画风库 IPC 契约：命令命名统一 `styleLibrary.<verb>`，事件经
 * `styleLibraryEventSchemas` 登记进 events.ts 的 `CONTRACT_EVENT_MODULES`
 * （并入信封 union 与 `validatedEvent`；runtime.ts 的 publish 对这两个
 * kind 另走 `validatedStyleLibraryEvent` 的分片本地校验）。契约文档：
 * `.workflow/evidence/visual-direction/task04/contract.md`。
 * 枚举值与任务 01 的 styleReference schema（@novelive/format/model/bible.ts）
 * 同名同值。
 */

import { contentRefSchema } from './refs'

const id = str({ minLength: 1 })

export const styleStatusValues = [
	'analyzing',
	'review',
	'ready',
	'needs_attention',
] as const
export const styleReferenceModeValues = ['samples', 'originals'] as const
// 分析流程三步：试画不再是步骤，是详情页手动、可跳过的区域
// （decisions 2026-12-07「画风库样本改为原图立绘化……」）。
export const styleStepNameValues = ['classify', 'describe', 'samples'] as const
export const styleAssetTypeValues = ['sprite', 'scene', 'cg'] as const
/**
 * 样本来源：`original` 原图本来就是干净立绘，原样拷成样本；`converted`
 * 从原图转换（人物重画成同一人物的立绘、场景/CG 重画成同一画面的 16:9
 * 版本）；`fill` 立绘不够时按原图设计习惯设计的新角色补画。
 */
export const styleSampleSourceValues = [
	'original',
	'converted',
	'fill',
	'adopted',
] as const
export const styleStepStateValues = [
	'pending',
	'running',
	'done',
	'failed',
] as const

const status = oneOf(styleStatusValues)
const referenceMode = oneOf(styleReferenceModeValues)
const stepState = oneOf(styleStepStateValues)

export const styleReferenceTagsDtoSchema = obj(
	{
		gender: opt(oneOf(['male', 'female'])),
		age: opt(oneOf(['child', 'teen', 'adult', 'elder'])),
	},
	{ open: true },
)

export const styleReferenceDtoSchema = obj(
	{
		id,
		// 画风目录内相对路径（originals/<refId>.<ext> 或 samples/<refId>.webp）。
		file: id,
		assetType: oneOf(styleAssetTypeValues),
		tags: opt(styleReferenceTagsDtoSchema),
		color: oneOf(['color', 'mono']),
		origin: oneOf(['original', 'sample']),
		classificationEdited: bool(),
		// 仅原图：分类判定它本来就是干净立绘（单人、站姿、空背景、至少到
		// 大腿、无道具遮挡），样本步原样拷贝不重画。
		cleanSprite: opt(bool()),
		sampleStatus: opt(oneOf(['pending', 'confirmed', 'discarded'])),
		// 仅样本：来源类型与来源原图（fill 没有来源原图）。
		sampleSource: opt(oneOf(styleSampleSourceValues)),
		sourceReferenceId: opt(id),
	},
	{ open: true },
)
export type StyleReferenceDto = Static<typeof styleReferenceDtoSchema>

/**
 * 一次手动试画：与作品正式出图同一套参考图和提示词通道，只用来看效果，
 * 不进样本。file / characterReference 是画风目录内相对路径（trials/）。
 */
export const styleTrialDtoSchema = obj(
	{
		id,
		assetType: oneOf(styleAssetTypeValues),
		prompt: id,
		characterDescription: opt(str()),
		characterReference: opt(id),
		file: id,
		// Epoch milliseconds。
		at: num(),
	},
	{ open: true },
)
export type StyleTrialDto = Static<typeof styleTrialDtoSchema>

/**
 * 步骤失败的结构化细节（契约文档 §2）：一张参考图/一个出图单元一条。
 * 参考图用 1-based 上传序号（index）与条目 id（referenceId）指代；
 * 出图单元用中文单元名（unit）指代——绝不带内部存储路径。message 是
 * 底层原文，只在这个字段里出现，界面在 Details 折叠里展示；创作者
 * 直接看到的横幅只是 step.error 的简短中文摘要。
 */
const stepFailureDetail = obj(
	{
		index: int({ minimum: 1 }),
		referenceId: opt(id),
		unit: opt(id),
		message: str(),
	},
	{ open: true },
)

const stepRecord = obj(
	{
		state: stepState,
		error: opt(str()),
		details: opt(arr(stepFailureDetail)),
	},
	{ open: true },
)

export const styleDtoSchema = obj(
	{
		id,
		name: id,
		userDescription: str(),
		generatedDescription: str(),
		negativePrompts: arr(str()),
		status,
		referenceMode,
		version: int({ minimum: 0 }),
		steps: obj({
			classify: stepRecord,
			describe: stepRecord,
			samples: stepRecord,
		}),
		references: arr(styleReferenceDtoSchema),
		trials: arr(styleTrialDtoSchema),
	},
	{ open: true },
)
export type StyleDto = Static<typeof styleDtoSchema>

export type StyleConfirmBlocker = 'unfinished_analysis' | 'no_confirmed_sample'

/**
 * 「确认入库」前置门槛（后端 styleLibrary.confirm 与详情页共用）：
 * 1. 三步分析全部 done（试画可以跳过，不是门槛）；
 * 2. 无论 samples 还是 originals 模式，都至少有一张已确认样本
 *    （originals 模式导出作品包不带原图，导入新工程后靠已确认样本与描述继续出图）。
 */
export function styleConfirmBlockers(style: {
	steps: Record<(typeof styleStepNameValues)[number], { state: string }>
	references: readonly { origin: string; sampleStatus?: string }[]
}): StyleConfirmBlocker[] {
	const blockers: StyleConfirmBlocker[] = []
	if (!styleStepNameValues.every((name) => style.steps[name].state === 'done'))
		blockers.push('unfinished_analysis')
	if (
		!style.references.some(
			(reference) =>
				reference.origin === 'sample' && reference.sampleStatus === 'confirmed',
		)
	)
		blockers.push('no_confirmed_sample')
	return blockers
}

const styleId = { styleId: id }
const characterReference = opt(obj({ fileName: id, bytesBase64: str() }))
const referenceId = { referenceId: id }

export const workStyleReferenceSchema = obj({
	styleId: id,
	name: id,
	version: int({ minimum: 1 }),
	description: str(),
	negativePrompts: arr(str()),
	samples: arr(
		obj({
			referenceId: id,
			assetType: oneOf(styleAssetTypeValues),
			contentRef: contentRefSchema,
		}),
	),
})
export type WorkStyleReference = Static<typeof workStyleReferenceSchema>
export const uncertainSample = '上次生成样本的结果不明，重新生成可能重复计费。'

export const styleLibraryCommands = {
	'styleLibrary.selectForWork': {
		input: obj({ workId: id, styleId: id }),
		output: workStyleReferenceSchema,
	},
	'styleLibrary.workReference': {
		input: obj({ workId: id }),
		output: workStyleReferenceSchema,
	},
	'styleLibrary.adoptForWork': {
		input: obj({
			workId: id,
			referenceId: id,
			expectedRevision: int({ minimum: 0 }),
		}),
		output: obj({
			styleRef: contentRefSchema,
			revision: int({ minimum: 1 }),
			staleDependentAssetIds: arr(id),
		}),
	},
	'styleLibrary.createFromWork': {
		input: obj({ workId: id, styleRef: contentRefSchema, name: id }),
		output: styleDtoSchema,
	},
	'styleLibrary.list': {
		input: obj({}),
		output: obj({ styles: arr(styleDtoSchema) }),
	},
	'styleLibrary.create': {
		input: obj({
			name: id,
			userDescription: opt(str()),
			negativePrompts: opt(arr(str())),
		}),
		output: styleDtoSchema,
	},
	'styleLibrary.uploadReference': {
		input: obj({ ...styleId, fileName: id, bytesBase64: str() }),
		output: styleDtoSchema,
	},
	'styleLibrary.deleteReference': {
		input: obj({ ...styleId, ...referenceId }),
		output: styleDtoSchema,
	},
	'styleLibrary.updateReference': {
		// 改分类/标签/彩色标记；落库时置 classificationEdited: true。
		input: obj({
			...styleId,
			...referenceId,
			assetType: opt(oneOf(['sprite', 'scene', 'cg'])),
			tags: opt(styleReferenceTagsDtoSchema),
			color: opt(oneOf(['color', 'mono'])),
		}),
		output: styleDtoSchema,
	},
	'styleLibrary.rename': {
		input: obj({ ...styleId, name: id }),
		output: styleDtoSchema,
	},
	'styleLibrary.updateDescription': {
		input: obj({
			...styleId,
			userDescription: opt(str()),
			negativePrompts: opt(arr(str())),
			generatedDescription: opt(str()),
		}),
		output: styleDtoSchema,
	},
	'styleLibrary.startAnalysis': {
		input: obj({ ...styleId, confirmResend: opt(bool()) }),
		output: styleDtoSchema,
	},
	'styleLibrary.stopAnalysis': {
		input: obj(styleId),
		output: styleDtoSchema,
	},
	'styleLibrary.confirmSamples': {
		// 逐张确认/弃用样本（refId 列表）；弃用样本文件删除。
		input: obj({ ...styleId, keep: arr(id), discard: arr(id) }),
		output: styleDtoSchema,
	},
	'styleLibrary.confirm': {
		// 确认入库：可顺带落库对生成描述的修改；version +1、status ready。
		input: obj({ ...styleId, generatedDescription: opt(str()) }),
		output: styleDtoSchema,
	},
	'styleLibrary.drawTrial': {
		// 画一张试画并等它画完；分析进行中拒绝。characterReference 是可选的
		// 人物参考图（上传原文件），存进 trials/ 作身份参考。
		input: obj({
			...styleId,
			assetType: oneOf(styleAssetTypeValues),
			prompt: id,
			confirmResend: opt(bool()),
			characterDescription: opt(str()),
			characterReference,
		}),
		output: styleDtoSchema,
	},
	'styleLibrary.deleteTrial': {
		input: obj({ ...styleId, trialId: id }),
		output: styleDtoSchema,
	},
	'styleLibrary.composeTrialPrompt': {
		// 只产出提示词文本，界面填回提示词框，由创作者自己点试画：
		// polish 润色创作者写的 prompt；suggest 有人物图时按图写，否则按画风构思。
		input: obj({
			...styleId,
			assetType: oneOf(styleAssetTypeValues),
			mode: oneOf(['polish', 'suggest']),
			prompt: opt(str()),
			characterDescription: opt(str()),
			characterReference,
		}),
		output: obj({ prompt: id }),
	},
	'styleLibrary.setReferenceMode': {
		input: obj({ ...styleId, mode: referenceMode }),
		output: styleDtoSchema,
	},
	'styleLibrary.deleteStyle': {
		// 回收站语义（契约 §1）：trash: true 而没有回收站/回收站失败时
		// 拒绝并报告——抛错在移除动作之前，目录原样留在 userData（输出里
		// removed 恒为 true，拒绝只能走抛错）；trashError 为线上契约形状
		// 保留（回收站实现报告部分失败的余地）。trash 缺省/false 彻底删除。
		input: obj({ ...styleId, trash: opt(bool()) }),
		output: obj({
			removed: lit(true),
			trashed: bool(),
			trashError: opt(str()),
		}),
	},
	'styleLibrary.readFile': {
		// 读 style 目录内文件（originals/samples/trials），界面显示用；
		// file 必须落在该 style 目录内，越界拒绝。
		input: obj({ ...styleId, file: id }),
		output: obj({ bytesBase64: str(), mimeType: str() }),
	},
} as const satisfies Record<string, { input: Schema; output: Schema }>

// 事件：scope 都是 'app'、scopeId 'app'（画风库是应用级，不属于任何作品；
// 与 usage.recorded 同一合同——事件只发「重读一次」信号加必要增量）。

/**
 * 任何 style.json 变更（创建、上传/删除参考、改分类/描述、确认样本、
 * 切换模式、删除、状态变化）：列表/详情重读 styleLibrary.list。
 */
export const styleLibraryChangedEventSchema = obj({
	type: lit('styleLibrary.changed'),
	payload: obj({ styleId: id }),
})
export type StyleLibraryChangedEvent = Static<
	typeof styleLibraryChangedEventSchema
>
export const styleLibraryChangedEvent = compile(styleLibraryChangedEventSchema)

/**
 * 步骤开始/完成/失败，以及步骤内的颗粒进度（samples 的每张图），
 * 界面用它驱动 Stepper 实时进度。
 */
export const styleLibraryProgressEventSchema = obj({
	type: lit('styleLibrary.progress'),
	payload: obj({
		styleId: id,
		step: oneOf(styleStepNameValues),
		state: stepState,
		detail: opt(str()),
		imagesDone: opt(int({ minimum: 0 })),
		imagesTotal: opt(int({ minimum: 0 })),
	}),
})
export type StyleLibraryProgressEvent = Static<
	typeof styleLibraryProgressEventSchema
>
export const styleLibraryProgressEvent = compile(
	styleLibraryProgressEventSchema,
)

/**
 * 两个事件 schema 的聚合对象：已登记进 events.ts 的
 * `CONTRACT_EVENT_MODULES`（capability `styleLibrary`），随之并入传输
 * 信封的 event union 与 `validatedEvent`；接收侧亦可按事件类型直接查
 * 本表或下方的 compiled validators。
 */
export const styleLibraryEventSchemas = {
	'styleLibrary.changed': styleLibraryChangedEventSchema,
	'styleLibrary.progress': styleLibraryProgressEventSchema,
} as const satisfies Record<string, Schema>

export const styleLibraryEventValidators = {
	'styleLibrary.changed': styleLibraryChangedEvent,
	'styleLibrary.progress': styleLibraryProgressEvent,
} as const

/**
 * 与 events.ts 的 `validatedEvent` 同合同的画风库事件校验：未知 kind 或
 * payload 不符即抛错。两个 kind 已随 `CONTRACT_EVENT_MODULES` 登记、
 * `validatedEvent` 同样覆盖它们；runtime.ts 的 publish 仍对这两个 kind
 * 走本函数的分片本地校验，UI 接收侧同理。
 */
export function validatedStyleLibraryEvent(event: unknown): {
	[K in keyof typeof styleLibraryEventSchemas]: Static<
		(typeof styleLibraryEventSchemas)[K]
	>
}[keyof typeof styleLibraryEventSchemas] {
	if (
		typeof event !== 'object' ||
		event === null ||
		!('type' in event) ||
		typeof event.type !== 'string' ||
		!(event.type in styleLibraryEventValidators)
	)
		throw new Error(
			`Invalid creator event: unknown kind ${JSON.stringify(
				typeof event === 'object' && event !== null && 'type' in event
					? event.type
					: undefined,
			)}`,
		)
	const kind = event.type as keyof typeof styleLibraryEventValidators
	if (!styleLibraryEventValidators[kind].check(event))
		throw new Error(`Invalid creator event payload for kind ${kind}`)
	return event as never
}
