import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'

export const artPaintSchema = obj({
	assetId: str({
		minLength: 1,
		description:
			'素材编号：立绘「角色/造型/表情」，地点「地点/变体」，事件图「cg-名字」。重画已有编号，采用后所有用到它的场次一起换；只想给某一场换图时另起变体编号（如 loot_house/gloomy），采用后再用 edit_scene 在那一场写 @bg loot_house/gloomy。',
	}),
	name: opt(
		str({
			description: '新编号必填：给创作者看的中文短名，如「赃物库·杀机」。',
		}),
	),
	kind: oneOf([
		'character',
		'expression',
		'location',
		'variant',
		'cg',
		'main-visual',
	] as const),
	subject: str({ minLength: 1 }),
	pose: str({ minLength: 1 }),
	camera: opt(str()),
	lighting: opt(str()),
	mood: str({ minLength: 1 }),
	expressionCue: opt(str()),
	description: opt(str()),
	baseAssetId: opt(str({ minLength: 1 })),
	characterId: opt(str({ minLength: 1 })),
	outfitId: opt(str({ minLength: 1 })),
	locationId: opt(str({ minLength: 1 })),
	chapterId: opt(str({ minLength: 1 })),
	keep: opt(arr(str())),
	retryNote: opt(
		str({
			description:
				'退回重画时，一句话写明这次要改掉什么。会原样写进绘图提示，槽位里不用重复。',
		}),
	),
	originals: opt(
		arr(str({ minLength: 1 }), {
			maxItems: 3,
			description:
				'照原书插图画时填它的编号（如「原图3」，从 assets_read 的 originals 里看到），这些图会交给绘图模型。默认照图里的样子画，只照构图或画法时另填 attachedAs。',
		}),
	),
	attachedAs: opt(
		oneOf(['look', 'composition', 'style'] as const, {
			description:
				'创作者在对话里附了图、要照着画时必填，附的图会一起交给绘图模型；没有附图就不填。look 照图里人物或景物的样子；composition 只照构图和姿势；style 照画法和配色。',
		}),
	),
	change: opt(
		str({
			minLength: 1,
			description:
				'只改一处、其余照旧时必填（换衣服颜色、去掉或加上饰品、改发色、调天色等）：写清改什么、改成什么样。底图是正在用的那张，还没定稿时是最近画的那张；要在别的候选上改就填 candidateId。要整张重新构思时不填；画表情差分不用填，它照基准图画。',
		}),
	),
	candidateId: opt(
		str({
			minLength: 1,
			description:
				'只配合 change 用：以这张候选为底图，编号在画完的回执里；不知道编号就不填。',
		}),
	),
	quality: opt(oneOf(['standard', 'hd'] as const)),
})

export type ArtPaintArgs = Static<typeof artPaintSchema>
