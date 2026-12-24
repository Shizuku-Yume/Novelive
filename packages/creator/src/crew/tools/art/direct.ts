import {
	arr,
	bool,
	map,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import type { Character } from '@novelive/format/model'
import {
	castAfter,
	formatScript,
	prepareStageEdit,
	type Scene,
	speakersOnStage,
} from '@novelive/format/script'
import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import {
	cardSlugLabel,
	chapterDisplayLabel,
	resolveInheritedAssetRegistry,
	sceneDisplayLabel,
	workAssetLabel,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import {
	DomainScriptError,
	readChapterScripts,
	saveSceneScript,
} from '../../../domain/script'
import { roleDisplayName } from '../crew-sync'
import {
	applyDirectivesToScene,
	assetPrefixOf,
	mergeSynonymousExpressions,
	validatePlannedAssetId,
} from './directives'
import { artError, cardSafeMessage, translateArtError } from './errors'
import {
	defaultAssetFilePath,
	resolveLocationBaseAssetId,
	workScope,
} from './helpers'
import { stagingAdvice, stagingDoubts } from './staging'
import type { ArtToolsContext, ExistingAssetCandidate } from './types'

const directiveItemSchema = obj({
	atLineId: str({
		description:
			'从哪一句开始生效：这一句显示出来时，画面已经换好。生气地说一句话，就填那句话自己的编号。填该句行尾的 4 位编号（如 "a1b2"），不填正文；填 "" 表示场景开头。',
	}),
	op: oneOf(['bg', 'show', 'hide', 'face', 'costume', 'cg'] as const),
	asset: opt(str()),
	slot: opt(oneOf(['left', 'center', 'right'] as const)),
	target: opt(str()),
})

const plannedAssetItemSchema = obj({
	characterId: opt(str({ minLength: 1 })),
	locationId: opt(str({ minLength: 1 })),
	characters: opt(
		arr(str({ minLength: 1 }), {
			description:
				'CG 必填：画面里露出来的角色编号（只露手也算）；没有人物填空数组。',
		}),
	),
	id: str({ minLength: 1 }),
	kind: oneOf(
		['character', 'expression', 'location', 'variant', 'cg'] as const,
		{
			description:
				'character 一套造型的常态立绘（新造型、变身也用它，编号以 neutral 结尾）；expression 同一造型的其他表情；location 地点；variant 同一地点换时间或状态，只用于地点；cg 事件插画。',
		},
	),
	name: str({
		minLength: 1,
		description:
			'给创作者看的中文短名，如「水果店老板」「王都小巷 · 白天」「昴之死」。',
	}),
	description: str({ minLength: 1 }),
	reason: opt(str()),
	base: opt(str({ minLength: 1 })),
})

const sceneSchema = obj({
	sceneId: str({ minLength: 1 }),
	directives: arr(directiveItemSchema),
	replaceScene: opt(
		bool({
			description:
				'重排已有场景时填 true：先清掉这一场原有的调度再写，directives 为空就是清空；不填则在原有指令后追加。',
		}),
	),
	newAssets: opt(
		arr(plannedAssetItemSchema, {
			description: '这一场第一次用到、要新画的素材；登记一次，后面各场直接用。',
		}),
	),
	merges: opt(map(str({ minLength: 1 }))),
})

const artDirectSchema = obj({
	chapterId: str({ minLength: 1 }),
	scenes: arr(sceneSchema, {
		minItems: 1,
		description:
			'按剧情顺序列出要排的各场，整章一次交齐，不要一场一场分开调用。',
	}),
})

type SceneArgs = Static<typeof sceneSchema> & { chapterId: string }

// art_direct 只能写回这六种舞台指令；replaceScene 时不能把 @move、镜头、
// 粒子等既有演出一并删掉——那些动作及其锚点必须原样保留。
const REPLACEABLE_ACTION_NAMES = new Set([
	'bg',
	'show',
	'hide',
	'face',
	'costume',
	'cg',
])

interface SceneDetails {
	chapterId: string
	sceneId: string
	directivesApplied: number
	sceneUpdated: boolean
	plannedAssetIds: string[]
	mergedExpressions: Record<string, string>
	errorMessage?: string
}

interface ArtDirectDetails extends Omit<SceneDetails, 'sceneId'> {
	scenes: Pick<
		SceneDetails,
		'sceneId' | 'directivesApplied' | 'sceneUpdated' | 'errorMessage'
	>[]
}

/**
 * 表情挂在没有立绘的造型上时改挂到已有造型，免得多画出一套不存在的衣服。
 * 只有一套造型的角色，指令里写错造型编号也照这一套来。
 */
function rebaseExpressions(
	params: SceneArgs,
	assetIds: string[],
	characters: readonly Character[],
) {
	// 类型由编号就能认出来：带表情段的是立绘，不为填错类型退回整场。
	const planned = (params.newAssets ?? []).map((asset) => {
		const face = asset.id.split('/')[2]
		if (!face || asset.kind === 'character' || asset.kind === 'expression')
			return asset
		return {
			...asset,
			kind:
				face === 'neutral' ? ('character' as const) : ('expression' as const),
		}
	})
	const outfits = (character: string) => [
		...new Set([
			...[...assetIds, ...planned.map((a) => a.id)]
				.map((id) => id.split('/'))
				.filter(([head, , face]) => head === character && face === 'neutral')
				.map(([, outfit]) => outfit),
			...(characters.find((c) => c.id === character)?.costumes ?? []).map(
				(c) => c.id,
			),
		]),
	]
	const renamed = new Map<string, string>()
	for (const { id, kind } of planned) {
		const [character, outfit, face] = id.split('/')
		if (kind !== 'expression' || !face) continue
		const known = outfits(character)
		if (!known.length || known.includes(outfit)) continue
		const target = known.includes('default') ? 'default' : known[0]
		renamed.set(id, `${character}/${target}/${face}`)
	}
	for (const { asset } of params.directives) {
		const [character, outfit, face] = asset?.split('/') ?? []
		if (!asset || !face || renamed.has(asset)) continue
		const known = outfits(character)
		if (known.length === 1 && known[0] !== outfit)
			renamed.set(asset, `${character}/${known[0]}/${face}`)
	}
	const rename = <T extends string | undefined>(id: T) =>
		(id && renamed.get(id)) || id
	return {
		explicitMerges:
			params.merges &&
			Object.fromEntries(
				Object.entries(params.merges).map(([from, to]) => [
					rename(from),
					rename(to),
				]),
			),
		directives: params.directives.map((d) => ({
			...d,
			asset: rename(d.asset),
		})),
		newAssets: planned.map((a) => {
			const id = renamed.get(a.id)
			return id ? { ...a, id, base: undefined } : a
		}),
	}
}

/**
 * 指令用了没登记的素材：设定集里这套造型的常态、同一造型的新表情当场补登记，
 * 其余只略过这一条，不连累整场演出。
 */
function registerMissing(
	merged: ReturnType<typeof mergeSynonymousExpressions>,
	registered: readonly { id: string; aliases: readonly string[] }[],
	characters: readonly Character[],
	nameOf: (characterId: string) => string,
) {
	const known = new Set(registered.flatMap((a) => [a.id, ...a.aliases]))
	for (const { id } of merged.newAssets) known.add(id)
	/** 表情都照常态画：漏登记常态时补上，否则整套表情只能用占位图。 */
	const ensureNeutral = (character: string, outfit: string, needed = false) => {
		const id = `${character}/${outfit}/neutral`
		if (known.has(id) || known.has(`${character}/${outfit}`)) return true
		const costume = characters
			.find((c) => c.id === character)
			?.costumes?.find((c) => c.id === outfit)
		if (!costume && !needed) return false
		known.add(id)
		merged.newAssets.unshift({
			id,
			kind: 'character',
			characterId: character,
			name: `${nameOf(character)}·${costume?.name ?? '常态'}`,
			description: [costume?.description, '自然站姿，神情平静。']
				.filter(Boolean)
				.join(' '),
		})
		return true
	}
	for (const { id, kind, base } of [...merged.newAssets]) {
		const [character, outfit, face] = id.split('/')
		if (kind === 'expression' && face && !base)
			ensureNeutral(character, outfit, true)
	}
	const skipped: string[] = []
	const directives = merged.directives.filter(({ op, asset }) => {
		if (op === 'hide' || !asset || asset === 'none' || known.has(asset))
			return true
		const [character, outfit, face] = asset.split('/')
		// 两段写法（角色/造型、角色/表情）按当时穿的那套解析。
		if (
			outfit &&
			!face &&
			(op === 'show' || op === 'face' || op === 'costume') &&
			[...known].some((id) => {
				const [head, middle, last] = id.split('/')
				return head === character && last && [middle, last].includes(outfit)
			})
		)
			return true
		if (face && ensureNeutral(character, outfit)) {
			if (known.has(asset)) return true
			const feeling = cardSlugLabel(face) ?? face.replace(/[-_]+/g, ' ')
			known.add(asset)
			merged.newAssets.push({
				id: asset,
				kind: 'expression',
				characterId: character,
				name: `${nameOf(character)}·${cardSlugLabel(face) ?? '新表情'}`,
				description: `${feeling}的表情`,
			})
			return true
		}
		skipped.push(`@${op} ${asset}`)
		return false
	})
	return { ...merged, directives, skipped }
}

/** 给路人登记立绘时另起了编号：显示名对得上本章说话人的，换成说话人的编号。 */
function useSpeakerIds(
	scenes: readonly Static<typeof sceneSchema>[],
	script: readonly Scene[],
	characters: readonly Character[],
	existing: readonly string[],
): Static<typeof sceneSchema>[] {
	const listed = new Set(characters.map((c) => c.id))
	const extras = new Map<string, string>()
	const speakers = new Set<string>()
	for (const line of script.flatMap((scene) => scene.lines)) {
		if (line.type !== 'text' || !line.speaker) continue
		speakers.add(line.speaker)
		if (line.alias && !listed.has(line.speaker))
			extras.set(line.alias, line.speaker)
	}
	const heads = new Map<string, string>()
	for (const { id, kind, name } of scenes.flatMap((s) => s.newAssets ?? [])) {
		const head = id.split('/')[0]
		if (
			kind !== 'character' ||
			listed.has(head) ||
			speakers.has(head) ||
			existing.some((other) => other.startsWith(`${head}/`))
		)
			continue
		const speaker = extras.get(name.split(/[·・]/)[0].trim())
		if (speaker) heads.set(head, speaker)
	}
	if (!heads.size) return [...scenes]
	const rename = <T extends string | undefined>(id: T) => {
		const [head, ...rest] = id?.split('/') ?? []
		const speaker = heads.get(head)
		return speaker ? [speaker, ...rest].join('/') : id
	}
	return scenes.map((scene) => ({
		...scene,
		directives: scene.directives.map((d) => ({
			...d,
			asset: rename(d.asset),
			target: rename(d.target),
		})),
		newAssets: scene.newAssets?.map((asset) => ({
			...asset,
			id: rename(asset.id) ?? asset.id,
			base: rename(asset.base),
			characterId: rename(asset.characterId),
			characters: asset.characters?.map((id) => rename(id) ?? id),
		})),
		merges:
			scene.merges &&
			Object.fromEntries(
				Object.entries(scene.merges).map(([from, to]) => [
					rename(from) ?? from,
					rename(to) ?? to,
				]),
			),
	}))
}

const TIME_OF_DAY =
	/\/(?:dawn|morning|day|noon|afternoon|sunset|dusk|evening|night|midnight|rain|snow|fog)$/

/** 同一个地方只换时间或天气，照已有的那张改，免得白天和夜里像两个地方。 */
function samePlace<
	T extends { id: string; kind: string; base?: string | undefined },
>(planned: readonly T[], existing: readonly string[]): T[] {
	const known = [...existing, ...planned.map((a) => a.id)].filter((id) =>
		TIME_OF_DAY.test(id),
	)
	return planned.map((asset) => {
		if (asset.kind !== 'location' || asset.base || !TIME_OF_DAY.test(asset.id))
			return asset
		const place = asset.id.replace(TIME_OF_DAY, '/')
		const same = known.filter((id) => id.startsWith(place))
		const base =
			existing.find((id) => same.includes(id)) ??
			same.find((id) => id === `${place}day`) ??
			same[0]
		return base === asset.id || existing.includes(asset.id)
			? asset
			: { ...asset, kind: 'variant', base }
	})
}

/** 第一句台词之前没有交代背景；写明 none 的黑屏不算漏。 */
function opensBlack({ lines }: Scene) {
	const first = lines.findIndex((line) => line.type === 'text')
	return (
		first >= 0 &&
		!lines
			.slice(0, first)
			.some((line) => line.type === 'action' && line.name === 'bg')
	)
}

async function lastBackground(ctx: ArtToolsContext, chapterId: string) {
	const chapters = ctx.project.store.listChapters(ctx.workId)
	const previous =
		chapters[chapters.findIndex((c) => c.chapterId === chapterId) - 1]
	if (!previous) return
	const { scenes } = await readChapterScripts(ctx.project, previous)
	const asset = scenes
		.flatMap((scene) => scene.parsed.flatMap(({ lines }) => lines))
		.findLast((line) => line.type === 'action' && line.name === 'bg')
	return asset?.type === 'action' && asset.args.asset !== 'none'
		? String(asset.args.asset)
		: undefined
}

async function directScene(
	ctx: ArtToolsContext,
	params: SceneArgs,
	signal: AbortSignal | undefined,
): Promise<{
	content: { type: 'text'; text: string }[]
	details: SceneDetails
	isError?: boolean
}> {
	const newAssets = params.newAssets ?? []
	for (const asset of newAssets) {
		const idError = validatePlannedAssetId(asset.id, asset.kind)
		if (idError) {
			return artError<SceneDetails>(idError, {
				chapterId: params.chapterId,
				sceneId: params.sceneId,
				directivesApplied: 0,
				sceneUpdated: false,
				plannedAssetIds: [],
				mergedExpressions: {},
				errorMessage: '资产编号格式无效，应为有效的资产标识。',
			})
		}
		const head = asset.id.split('/')[0]
		if (
			(asset.kind === 'character' || asset.kind === 'expression') &&
			asset.characterId &&
			asset.characterId !== head
		) {
			return artError<SceneDetails>(
				`角色编号「${asset.characterId}」与资产编号「${asset.id}」首段「${head}」不一致。`,
				{
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
					errorMessage: '角色编号与资产编号首段不一致。',
				},
			)
		}
		if (
			(asset.kind === 'location' || asset.kind === 'variant') &&
			asset.locationId &&
			asset.locationId !== head
		) {
			return artError<SceneDetails>(
				`地点编号「${asset.locationId}」与资产编号「${asset.id}」首段「${head}」不一致。`,
				{
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
					errorMessage: '地点编号与资产编号首段不一致。',
				},
			)
		}
	}

	for (const directive of params.directives) {
		if (directive.op === 'hide' && !directive.target && !directive.asset) {
			return artError<SceneDetails>('舞台指令 @hide 缺少必填参数 target。', {
				chapterId: params.chapterId,
				sceneId: params.sceneId,
				directivesApplied: 0,
				sceneUpdated: false,
				plannedAssetIds: [],
				mergedExpressions: {},
				errorMessage: '舞台隐藏指令缺少必填的目标参数。',
			})
		}
		if (directive.op !== 'hide' && !directive.asset) {
			return artError<SceneDetails>(
				`舞台指令 @${directive.op} 缺少必填参数 asset。`,
				{
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
					errorMessage: '舞台指令缺少必填的资产参数。',
				},
			)
		}
	}

	const existingRecords = ctx.project.store.listAssets(ctx.workId)
	const inheritedRegistry = await resolveInheritedAssetRegistry(
		ctx.project,
		workScope(ctx),
	)
	const bible = await resolveInheritedBible(ctx.project, workScope(ctx))

	const existingCandidates: ExistingAssetCandidate[] = [
		...existingRecords.map((record) => ({
			id: record.assetId,
			kind: record.kind,
			description:
				typeof record.metadata.description === 'string'
					? record.metadata.description
					: undefined,
		})),
		...inheritedRegistry.registry.entries
			.filter((entry) => !existingRecords.some((r) => r.assetId === entry.id))
			.map((entry) => ({
				id: entry.id,
				kind: entry.type,
			})),
	]

	const combined = mergeSynonymousExpressions({
		...rebaseExpressions(
			params,
			existingCandidates.map((a) => a.id),
			bible.character,
		),
		existingAssets: existingCandidates,
		bibleCharacters: bible.character,
	})
	if (combined.errors.length > 0) {
		return artError<SceneDetails>(combined.errors.join(' '), {
			chapterId: params.chapterId,
			sceneId: params.sceneId,
			directivesApplied: 0,
			sceneUpdated: false,
			plannedAssetIds: [],
			mergedExpressions: {},
		})
	}

	const registered = new Map(
		inheritedRegistry.registry.entries.map((entry) => [entry.id, entry]),
	)
	const merged = registerMissing(
		combined,
		existingCandidates.map(({ id }) => ({
			id,
			aliases: registered.get(id)?.aliases ?? [],
		})),
		bible.character,
		(id) =>
			bible.character.find((c) => c.id === id)?.name ??
			workAssetLabel(ctx.project, ctx.workId, id).split('·')[0],
	)

	let sceneUpdated = false
	let clearedDirectives = 0
	let notes: string[] = []
	/** 演到这一场为止的各场，用来查当时穿的是哪套。 */
	let staged: Scene[] = []
	if (merged.directives.length > 0 || params.replaceScene === true) {
		const ref = {
			volumeId: ctx.volumeId,
			workId: ctx.workId,
			chapterId: params.chapterId,
		}
		try {
			const chapter = await readChapterScripts(ctx.project, ref)
			const index = chapter.scenes.findIndex(
				(s) => s.sceneId === params.sceneId,
			)
			const baseScene = chapter.scenes[index]?.parsed[0]
			if (baseScene) {
				const sourceScene =
					params.replaceScene === true
						? {
								...baseScene,
								lines: baseScene.lines.filter(
									(line) =>
										line.type !== 'action' ||
										!REPLACEABLE_ACTION_NAMES.has(line.name),
								),
							}
						: baseScene
				if (params.replaceScene === true)
					clearedDirectives = baseScene.lines.length - sourceScene.lines.length
				const { scene: placed, misplaced } = applyDirectivesToScene(
					sourceScene,
					merged.directives,
					params.replaceScene === true,
				)
				// 章节开头漏了背景会是黑屏：剧情连着，先接上一章末尾的画面。
				const opening =
					index === 0 && opensBlack(placed)
						? await lastBackground(ctx, params.chapterId)
						: undefined
				const nextScene: Scene = opening
					? {
							...placed,
							lines: [
								{
									type: 'action',
									name: 'bg',
									args: { asset: opening },
									line: 0,
									col: 0,
								},
								...placed.lines,
							],
						}
					: placed
				const assets = new Map(registered)
				for (const { id, kind } of [
					...existingCandidates,
					...merged.newAssets,
				]) {
					if (assets.has(id)) continue
					if (
						kind === 'character' ||
						kind === 'expression' ||
						kind === 'location' ||
						kind === 'variant' ||
						kind === 'cg'
					)
						assets.set(id, {
							id,
							type: kind,
							path: defaultAssetFilePath(ctx.volumeId, ctx.workId, id),
							status: 'pending',
							aliases: [],
						})
				}
				const arranged = prepareStageEdit(
					chapter.scenes.map((s) => s.parsed[0]),
					index,
					nextScene,
					[...assets.values()],
				)
				const played = [
					...chapter.scenes.slice(0, index).map((s) => s.parsed[0]),
					arranged,
				]
				staged = played
				const known = [...assets.values()]
				notes = stagingAdvice(
					stagingDoubts(
						arranged,
						castAfter(played, known),
						undefined,
						speakersOnStage(played, known),
					),
					bible.character,
					arranged,
				)
				// 编号只写「某处/白天」，看不出画的是哪间房：把画面摆在场名旁边让导演核对。
				const pictured = backgroundPictures(ctx, arranged, merged.newAssets)
				if (pictured)
					notes.unshift(`「${arranged.title}」的背景画的是${pictured}。`)
				if (index === 0 && opensBlack(placed))
					notes.unshift(
						opening
							? '本章开头没写背景，已先接上一章末尾的画面；地点不同就补一条 bg。'
							: '本章开头没有背景，玩家会看到黑屏，请补一条 bg。',
					)
				if (misplaced)
					notes.unshift(
						`${misplaced} 条指令的行号不在本场，已接在各自前一条指令后面；位置不对再补交这一场。`,
					)
				if (merged.skipped.length)
					notes.unshift(
						`素材没有登记，略过了 ${merged.skipped.join('、')}；确实要用就登记后补交。`,
					)
				const formatted = formatScript([arranged])
				signal?.throwIfAborted()
				await saveSceneScript(ctx.project, {
					ref,
					expectedRevision: chapter.chapterRecord?.revision,
					sceneId: params.sceneId,
					source: formatted,
					actor: ctx.role,
					customMarks: ctx.customMarks,
					assignLineIds: true,
					signal,
				})
				sceneUpdated = true
			}
		} catch (error) {
			if (
				error instanceof DomainScriptError &&
				(error.code === 'scene_not_found' || error.code === 'chapter_not_found')
			) {
				sceneUpdated = false
			} else {
				const msg = translateArtError(error, '写入场景调度指令时发生异常。')
				return artError<SceneDetails>(msg, {
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: merged.appliedMerges,
					errorMessage:
						cardSafeMessage(msg) ??
						'写入场景调度指令时发生异常，请核对指令参数与锚点行号。',
				})
			}
		}
	}

	const wornAt = (cg: string) => {
		const worn: Record<string, string> = {}
		for (const line of staged.flatMap((scene) => scene.lines)) {
			if (line.type !== 'action') continue
			const [id, outfit, face] = String(line.args.asset ?? '').split('/')
			if (line.name === 'cg' && id === cg) break
			if (line.name === 'show' && outfit) worn[id] = outfit
			else if (outfit && (face || line.name === 'costume')) worn[id] = outfit
		}
		return worn
	}
	const plannedAssetIds: string[] = []
	for (const asset of samePlace(
		merged.newAssets,
		existingCandidates.map((a) => a.id),
	)) {
		const [firstSeg, secondSeg] = asset.id.split('/')
		const resolvedCharacterId =
			asset.kind === 'character' || asset.kind === 'expression'
				? (asset.characterId ?? firstSeg)
				: asset.characterId
		const resolvedOutfitId =
			asset.kind === 'character' || asset.kind === 'expression'
				? secondSeg
				: undefined
		const resolvedLocationId =
			asset.kind === 'location' || asset.kind === 'variant'
				? (asset.locationId ?? firstSeg)
				: asset.locationId
		const requestedBase =
			asset.base ??
			(asset.kind === 'expression'
				? `${assetPrefixOf(asset.id)}/neutral`
				: asset.kind === 'variant' && resolvedLocationId
					? resolveLocationBaseAssetId(
							ctx.project,
							ctx.workId,
							resolvedLocationId,
						)
					: undefined)
		const inferredBase = requestedBase === asset.id ? undefined : requestedBase
		signal?.throwIfAborted()
		ctx.project.store.upsertAsset({
			workId: ctx.workId,
			assetId: asset.id,
			kind: asset.kind === 'location' && inferredBase ? 'variant' : asset.kind,
			scopeLevel: 'work',
			scopeId: ctx.workId,
			baseAssetId: inferredBase,
			filePath: defaultAssetFilePath(ctx.volumeId, ctx.workId, asset.id),
			status: 'pending',
			...(asset.kind === 'cg' && asset.characters
				? {
						depicts: {
							characters: asset.characters,
							...(resolvedLocationId ? { location: resolvedLocationId } : {}),
						},
					}
				: {}),
			metadata: {
				planned: true,
				...(resolvedCharacterId ? { characterId: resolvedCharacterId } : {}),
				...(resolvedOutfitId ? { outfitId: resolvedOutfitId } : {}),
				...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
				name: asset.name,
				description: asset.description,
				...(asset.kind === 'cg' ? { outfits: wornAt(asset.id) } : {}),
				...(asset.reason ? { reason: asset.reason } : {}),
				chapterId: params.chapterId,
				sceneId: params.sceneId,
			},
		})
		plannedAssetIds.push(asset.id)
	}

	const mergedCount = Object.keys(merged.appliedMerges).length
	const textSummary = [
		`场景 ${params.sceneId} 已排好：`,
		sceneUpdated
			? params.replaceScene === true
				? `已清除 ${clearedDirectives} 条旧舞台指令，写入 ${merged.directives.length} 条；`
				: `已写入 ${merged.directives.length} 条舞台指令；`
			: `已校验 ${merged.directives.length} 条舞台指令；`,
		`登记待绘制资产 ${plannedAssetIds.length} 项；`,
		mergedCount > 0 ? `自动/显式合并同义表情 ${mergedCount} 处。` : '',
		...notes,
	]
		.filter(Boolean)
		.join('')

	return {
		content: [{ type: 'text', text: textSummary }],
		details: {
			chapterId: params.chapterId,
			sceneId: params.sceneId,
			directivesApplied: merged.directives.length,
			sceneUpdated,
			plannedAssetIds,
			mergedExpressions: merged.appliedMerges,
		},
	}
}

function backgroundPictures(
	{ project, workId }: ArtToolsContext,
	{ lines }: Scene,
	fresh: readonly { id: string; name?: string; description?: string }[],
) {
	const ids = lines.flatMap((line) =>
		line.type === 'action' && line.name === 'bg' ? String(line.args.asset) : [],
	)
	return [...new Set(ids)]
		.flatMap((id) => {
			const { name, description } =
				fresh.find((asset) => asset.id === id) ??
				project.store.getAsset(workId, id)?.metadata ??
				{}
			return name
				? `${name}${description ? `（${String(description).slice(0, 90)}）` : ''}`
				: []
		})
		.join('、')
}

export function createArtDirectTool(ctx: ArtToolsContext) {
	const artDirect = defineCrewTool<typeof artDirectSchema, ArtDirectDetails>({
		name: 'art_direct',
		label: '舞台调度与资产规划',
		description:
			'仅限分镜导演调用：校验并写入整章各场的舞台调度，自动合并同义表情并登记待绘制的美术资产。',
		parameters: artDirectSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, { chapterId, scenes: input }, signal) {
			const none = {
				chapterId,
				directivesApplied: 0,
				sceneUpdated: false,
				plannedAssetIds: [],
				mergedExpressions: {},
				scenes: [],
			}
			if (ctx.role !== 'director')
				return artError<ArtDirectDetails>(
					`权限不足：舞台调度与资产规划仅限分镜导演执行，当前角色为「${roleDisplayName(ctx.role)}」。`,
					none,
				)
			const [script, bible] = await Promise.all([
				readChapterScripts(ctx.project, {
					volumeId: ctx.volumeId,
					workId: ctx.workId,
					chapterId,
				}).then(
					(chapter) => chapter.scenes.flatMap((s) => s.parsed),
					(error) => {
						if (error instanceof DomainScriptError) return []
						throw error
					},
				),
				resolveInheritedBible(ctx.project, workScope(ctx)),
			])
			const scenes = useSpeakerIds(
				input,
				script,
				bible.character,
				ctx.project.store.listAssets(ctx.workId).map((a) => a.assetId),
			)
			const results: Awaited<ReturnType<typeof directScene>>[] = []
			// 后一场接着前一场的台面，只能按顺序写。
			for (const scene of scenes)
				results.push(await directScene(ctx, { ...scene, chapterId }, signal))
			const done = results.flatMap((r) => r.details ?? [])
			const failed = results.filter((r) => r.isError)
			const details: ArtDirectDetails = {
				chapterId,
				directivesApplied: done.reduce((n, d) => n + d.directivesApplied, 0),
				sceneUpdated: done.some((d) => d.sceneUpdated),
				plannedAssetIds: [...new Set(done.flatMap((d) => d.plannedAssetIds))],
				mergedExpressions: Object.assign(
					{},
					...done.map((d) => d.mergedExpressions),
				),
				scenes: done.map(
					({ sceneId, directivesApplied, sceneUpdated, errorMessage }, i) => ({
						sceneId,
						directivesApplied,
						sceneUpdated,
						...(results[i].isError
							? { errorMessage: errorMessage ?? '这一场没有写入。' }
							: {}),
					}),
				),
			}
			const text = results
				.map((r, i) => {
					const said = r.content
						.map((c) => (c.type === 'text' ? c.text : ''))
						.join('')
					return r.isError
						? `场景 ${scenes[i].sceneId} 没有写入：${said}`
						: said
				})
				.join('\n')
			if (failed.length === results.length)
				return artError<ArtDirectDetails>(text, {
					...details,
					errorMessage: details.scenes[0].errorMessage,
				})
			return {
				content: [
					{
						type: 'text',
						text: [
							text,
							failed.length && '只需改正并补交没有写入的场景。',
							text.includes('的背景画的是') &&
								'逐场核对：背景画的不是这场戏发生的地方，就登记新背景，把那一场带 replaceScene 重交；说明里只写真正换了的。',
						]
							.filter(Boolean)
							.join('\n'),
					},
				],
				details,
			}
		},
		present(_args, result, context) {
			if (context.status === 'error' || result?.isError) {
				return {
					kind: 'tool_result',
					status: 'error',
					title: '舞台调度规划失败',
					summary: sanitizeCardText(
						result?.details?.errorMessage ?? '舞台指令或资产编号校验未通过。',
					),
				}
			}
			if (!result?.details) {
				return {
					kind: 'tool_result',
					status: 'running',
					title: '正在执行舞台调度规划',
					summary: '正在校验资产编号并合并同义表情…',
				}
			}
			const { details } = result
			const mergedEntries = Object.entries(details.mergedExpressions)
			const fields: UiCardField[] = [
				{
					label: '目标场景',
					value: `${chapterDisplayLabel(ctx.project, ctx.workId, details.chapterId)} / ${details.scenes.length > 1 ? `${details.scenes.length} 场` : sceneDisplayLabel(details.scenes[0].sceneId)}`,
				},
				{
					label: '舞台指令',
					value: `${details.directivesApplied} 条（${details.sceneUpdated ? '已写入脚本' : '已校验'}）`,
				},
				{
					label: '待绘新资产',
					value:
						details.plannedAssetIds.length === 0
							? '无新增资产'
							: sanitizeCardText(
									details.plannedAssetIds
										.map((assetId) =>
											workAssetLabel(ctx.project, ctx.workId, assetId),
										)
										.join('、'),
								),
				},
			]
			if (mergedEntries.length > 0) {
				fields.push({
					label: '同义表情合并',
					value: sanitizeCardText(
						mergedEntries
							.map(
								([from, to]) =>
									`${workAssetLabel(ctx.project, ctx.workId, from)} → ${workAssetLabel(ctx.project, ctx.workId, to)}`,
							)
							.join('；'),
					),
				})
			}
			return {
				kind: 'tool_result',
				status: 'success',
				title: '舞台调度规划完成',
				summary: `已处理 ${details.directivesApplied} 条舞台指令，登记 ${details.plannedAssetIds.length} 项待绘资产${mergedEntries.length > 0 ? `，合并 ${mergedEntries.length} 处同义表情` : ''}。`,
				fields,
			}
		},
	})
	return artDirect
}
