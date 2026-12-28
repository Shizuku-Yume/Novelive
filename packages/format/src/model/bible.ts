import {
	arr,
	bool,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { assetId, entityId, open, paragraphId, version } from './metadata'

const entry = {
	id: entityId,
	status: oneOf(['candidate', 'confirmed']),
	firstSeenChapter: opt(entityId),
	revealedChapter: opt(entityId),
	conflict: opt(str()),
}
const change = obj({ chapterId: entityId, field: str(), value: str() }, open)
export const paragraphRefSchema = obj(
	{ chapterId: entityId, paragraphId },
	open,
)
const voiceSample = obj({ paragraphId, quote: str() }, open)
// `name` 是给人看的短名（「运动服」），`description` 是给画师看的完整描述。
const shape = obj({ id: entityId, name: opt(str()), description: str() }, open)

/** 造型、表情、地点变体的展示名。旧条目没有短名时，取描述的第一小句。 */
export function lookName(look: { name?: string; description?: string }) {
	if (look.name?.trim()) return look.name.trim()
	const text = look.description?.split(/[，。；、,;.\n]/u)[0].trim() ?? ''
	return text.length > 14 ? `${text.slice(0, 13)}…` : text
}
const reference = obj({ path: str(), description: str() }, open)
const gender = oneOf(['male', 'female'])
const age = oneOf(['child', 'teen', 'adult', 'elder'])
const figureTags = obj({ gender: opt(gender), age: opt(age) }, open)
const styleReference = obj(
	{
		path: str(),
		description: str(),
		assetType: opt(oneOf(['sprite', 'scene', 'cg'])),
		tags: opt(figureTags),
		origin: opt(oneOf(['original', 'sample'])),
	},
	open,
)
const named = { name: str(), originalName: opt(str()) }

/** Screen direction of the verified base drawing, not the character's anatomical left. */
export const costumeFacingSchema = obj({
	assetId,
	contentId: str({ minLength: 1 }),
	direction: oneOf(['unknown', 'left', 'front', 'right']),
	/** Absence means the drawing has not been judged for asymmetric details. */
	asymmetric: opt(bool()),
})

const characterFields = {
	...entry,
	...named,
	aliases: arr(str()),
	figure: opt(figureTags),
	major: opt(bool()),
	addresses: opt(arr(obj({ speakerId: entityId, name: str() }, open))),
	identity: opt(str()),
	/** 身高相对普通成年人的比例；播放器按它摆立绘大小。 */
	stature: opt(num({ minimum: 0.05, maximum: 3 })),
	personality: opt(str()),
	speech: opt(str()),
	appearance: opt(
		obj(
			{
				description: str(),
				anchorFeatures: opt(arr(str())),
				keyColors: opt(
					obj({ hair: str(), eyes: str(), clothing: str() }, open),
				),
				// 逐字段来源（spec「外形卡字段标明来自插图还是原文」；任务 08
				// 修复轮）：'illustration' 值以插图为准、'text' 插图没体现保留
				// 原文。optional——旧工程没有它，写作端（synthesis.entity-card）
				// 按卡片有没有裁图输入兜底填写；缺席时界面按卡片级事实判定。
				sources: opt(
					obj(
						{
							description: opt(oneOf(['illustration', 'text'])),
							hair: opt(oneOf(['illustration', 'text'])),
							eyes: opt(oneOf(['illustration', 'text'])),
							clothing: opt(oneOf(['illustration', 'text'])),
						},
						open,
					),
				),
			},
			open,
		),
	),
	// A drawn costume need not have a planned costume entry, especially in old works.
	costumeFacings: opt(arr(costumeFacingSchema)),
	costumes: opt(
		arr(
			obj(
				{
					id: entityId,
					name: opt(str()),
					description: str(),
					fromChapter: opt(entityId),
					/** 只在特定事件中出现，不画常态立绘。 */
					eventOnly: opt(bool()),
				},
				open,
			),
		),
	),
	expressions: opt(arr(shape)),
	references: opt(arr(reference)),
	reuse: opt(oneOf(['reusable', 'one-off'])),
	voice: opt(
		obj(
			{
				samples: arr(voiceSample),
				notes: opt(str()),
			},
			open,
		),
	),
	evidence: opt(arr(paragraphRefSchema)),
	knows: opt(arr(obj({ chapterId: entityId, fact: str() }, open))),
	changes: opt(arr(change)),
}
export const characterSchema = obj(characterFields, open)
export const characterUpdateSchema = obj(
	{ ...characterFields, aliases: opt(characterFields.aliases) },
	open,
)
export const relationSchema = obj(
	{
		...entry,
		from: entityId,
		to: entityId,
		description: str(),
		changes: opt(arr(change)),
	},
	open,
)
export const locationSchema = obj(
	{
		...entry,
		...named,
		description: str(),
		variants: opt(arr(shape)),
		references: opt(arr(reference)),
		changes: opt(arr(change)),
	},
	open,
)
export const timelineEntrySchema = obj(
	{
		...entry,
		chapterId: entityId,
		event: str(),
		storyTime: opt(str()),
	},
	open,
)
export const foreshadowingEntrySchema = obj(
	{
		...entry,
		description: str(),
		plantedChapter: entityId,
		resolvedChapter: opt(entityId),
	},
	open,
)
export const styleSchema = obj(
	{
		...entry,
		description: str(),
		narration: opt(str()),
		negativePrompts: opt(arr(str())),
		references: opt(arr(styleReference)),
		// 画风来源（spec「画风怎么定」；均可选，旧工程照常读）：
		// library = 创作者指定的画风库画风（记画风库 id 与复制时的版本）；
		// illustration = 原作彩色插图；sample = 工作台画风样张；
		// none = 纯文字兜底（没有任何参考图）。
		source: opt(
			union([
				obj(
					{
						kind: lit('library'),
						styleId: str(),
						version: int({ minimum: 0 }),
					},
					open,
				),
				obj({ kind: lit('illustration') }, open),
				obj({ kind: lit('sample') }, open),
				obj({ kind: lit('none') }, open),
			]),
		),
		// 「没有参考图」标记：纯文字兜底画风为 true，工作台据此提示
		// 「没有参考图，画风会偏 AI 默认」；有了真实参考图（确认主视觉、
		// 绑定画风库、选中样张）后这个字段被移除而不是置 false。
		noReferenceImage: opt(bool()),
		// 本作补充（visual-direction 任务 08）：画风库来源的作品把库
		// 画风描述复制进 description（只读基底），这部作品在画风上的
		// 额外要求单独写进 supplement——出图拼装接在 description 之后
		// ，不写回 description，
		// 库文本后续变动不会让补充失真。旧工程没有此字段照常读。
		supplement: opt(str()),
	},
	open,
)
export const glossaryEntrySchema = obj(
	{
		...entry,
		original: str(),
		written: str(),
		pronunciation: opt(str()),
		category: str(),
		note: opt(str()),
	},
	open,
)

export type ParagraphRef = Static<typeof paragraphRefSchema>

export const characterFileSchema = obj(
	{ ...version, entries: arr(characterSchema) },
	open,
)
export const locationFileSchema = obj(
	{ ...version, entries: arr(locationSchema) },
	open,
)
export const relationsFileSchema = obj(
	{ ...version, entries: arr(relationSchema) },
	open,
)
export const timelineFileSchema = obj(
	{ ...version, entries: arr(timelineEntrySchema) },
	open,
)
export const foreshadowingFileSchema = obj(
	{ ...version, entries: arr(foreshadowingEntrySchema) },
	open,
)
export const styleFileSchema = obj(
	{ ...version, entries: arr(styleSchema) },
	open,
)
export const glossarySchema = obj(
	{ ...version, entries: arr(glossaryEntrySchema) },
	open,
)

export type Character = Static<typeof characterSchema>
export type Relation = Static<typeof relationSchema>
export type Location = Static<typeof locationSchema>
export type TimelineEntry = Static<typeof timelineEntrySchema>
export type ForeshadowingEntry = Static<typeof foreshadowingEntrySchema>
export type Style = Static<typeof styleSchema>
export type Glossary = Static<typeof glossarySchema>
