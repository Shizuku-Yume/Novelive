import { isDeepStrictEqual } from 'node:util'
import type { Character } from '@novelive/format/model'
import {
	ambientSounds,
	castAfter,
	formatScript,
	isAudioAction,
	prepareStageEdit,
	type Scene,
	speakersOnStage,
	withExtraSpeakers,
} from '@novelive/format/script'
import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import {
	cardSlugLabel,
	chapterDisplayLabel,
	plannedAssetName,
	resolveInheritedAssetRegistry,
	sceneDisplayLabel,
	workAssetLabel,
} from '../../../domain/assets'
import { eventOnlyLook, resolveInheritedBible } from '../../../domain/bible'
import { readMusicCatalogue } from '../../../domain/music'
import {
	readVisiblePlan,
	type ScenePlan,
	type VisibleChange,
	visibleLineKeys,
} from '../../../domain/screening'
import {
	DomainScriptError,
	readChapterScripts,
	saveSceneScript,
	validateSceneScript,
} from '../../../domain/script'
import { roleDisplayName } from '../crew-sync'
import { type Cut, sceneContinuity } from './continuity'
import {
	type ArtDirectDetails,
	directReceipt,
	feedback,
	type SceneDetails,
	type SceneResult,
} from './direct-receipt'
import { artDirectSchema, type DirectSceneInput } from './direct-schema'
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
import { validateLocalEdits } from './local-edit'
import { performScene, type SceneSelection, selectScene } from './performances'
import { verifyReturns } from './return'
import { stagingAdvice, stagingDoubts } from './staging'
import type { ArtToolsContext, ExistingAssetCandidate } from './types'
import {
	allocateShots,
	type ChapterShots,
	verifyFollowing,
	verifyShots,
} from './visible'
import { applyVoiceSources } from './wide-speech'

type SceneArgs = DirectSceneInput & {
	chapterId: string
	changes?: VisibleChange[]
	narration?: ChapterShots['narration']
	plan?: ChapterShots
	priorReturns?: ChapterShots['aftermath']
	verify?: boolean
	source?: string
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
		if (asset.pose)
			return {
				...asset,
				base: asset.base ?? `${assetPrefixOf(asset.id)}/neutral`,
			}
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
			...(characters.find((c) => c.id === character)?.costumes ?? [])
				.filter((c) => !c.eventOnly)
				.map((c) => c.id),
		]),
	]
	const renamed = new Map<string, string>()
	for (const { id, kind, pose } of planned) {
		const [character, outfit, face] = id.split('/')
		if (pose || kind !== 'expression' || !face) continue
		const known = outfits(character)
		if (!known.length || known.includes(outfit)) continue
		const target = known.includes('default') ? 'default' : known[0]
		renamed.set(id, `${character}/${target}/${face}`)
	}
	for (const { asset } of params.directives) {
		const [character, outfit, face] = asset?.split('/') ?? []
		if (!asset || !face || renamed.has(asset)) continue
		if (planned.some((a) => a.id === asset && a.pose)) continue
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
	scenes: readonly DirectSceneInput[],
	script: readonly Scene[],
	characters: readonly Character[],
	existing: readonly string[],
): DirectSceneInput[] {
	const listed = new Set(characters.map((c) => c.id))
	const extras = new Map<string, string | null>()
	const speakers = new Set<string>()
	for (const line of script.flatMap((scene) => scene.lines)) {
		if (line.type !== 'text' || !line.speaker) continue
		speakers.add(line.speaker)
		if (line.alias) {
			const other = extras.get(line.alias)
			extras.set(
				line.alias,
				listed.has(line.speaker) ||
					(other !== undefined && other !== line.speaker)
					? null
					: line.speaker,
			)
		}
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
		decisions: scene.decisions?.map((d) => ({
			...d,
			target: rename(d.target),
		})),
		aftermath: scene.aftermath?.map((item) => ({
			...item,
			asset: rename(item.asset),
			retired: item.retired?.map((id) => rename(id) ?? id),
			absent: item.absent?.map((id) => rename(id) ?? id),
		})),
		offscreen: scene.offscreen?.map((v) => ({
			...v,
			characterId: rename(v.characterId) ?? v.characterId,
		})),
		performances: scene.performances?.map((op) =>
			op.target ? { ...op, target: rename(op.target) } : op,
		),
		newAssets: scene.newAssets?.map((asset) => ({
			...asset,
			id: rename(asset.id) ?? asset.id,
			base: rename(asset.base),
			characterId: rename(asset.characterId),
			continuity: asset.continuity && {
				...asset.continuity,
				actors: asset.continuity.actors.map((actor) => ({
					...actor,
					characterId: rename(actor.characterId) ?? actor.characterId,
				})),
			},
			characters: asset.characters?.map((id) => rename(id) ?? id),
			outfits:
				asset.outfits &&
				Object.fromEntries(
					Object.entries(asset.outfits).map(([id, look]) => [
						rename(id) ?? id,
						look,
					]),
				),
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

/** 到第一句露出舞台的正文才需要背景；全场插画和明确写出的黑场都不算漏。 */
function opensBlack({ lines }: Scene) {
	let covered = false
	for (const line of lines) {
		if (line.type === 'text' && !covered) return true
		if (line.type !== 'action') continue
		if (line.name === 'bg') return false
		if (line.name === 'cg') covered = line.args.asset !== 'none'
	}
	return false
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

/** 每路只改本场明确提交的值；未指定的声音和画面都保留。 */
function setSceneAudio(scene: Scene, { sound, music }: SceneArgs): Scene {
	if (sound === undefined && music === undefined) return scene
	for (const line of scene.lines) {
		if (line.type !== 'action') break
		if (line.name === 'sound' && line.args.preset === sound) sound = undefined
		if (line.name === 'music' && line.args.track === music) music = undefined
		if (sound === undefined && music === undefined) return scene
	}
	const lines: Scene['lines'] = []
	if (sound !== undefined)
		lines.push({
			type: 'action',
			name: 'sound',
			args: { preset: sound },
			line: 0,
			col: 0,
		})
	if (music !== undefined)
		lines.push({
			type: 'action',
			name: 'music',
			args: { track: music },
			line: 0,
			col: 0,
		})
	for (const line of scene.lines) {
		if (
			isAudioAction(line) &&
			(line.name === 'sound' ? sound : music) !== undefined
		)
			continue
		lines.push(line)
	}
	return { ...scene, lines }
}

async function directScene(
	ctx: ArtToolsContext,
	params: SceneArgs,
	signal: AbortSignal | undefined,
	onSaved?: (details: SceneDetails, revision?: number) => void,
): Promise<SceneResult> {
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
		if (directive.op === 'filter') {
			if (
				directive.value !== undefined &&
				!directive.asset &&
				!directive.target &&
				!directive.slot &&
				!directive.mode
			)
				continue
			return artError<SceneDetails>(
				'校色只填 filter 和亮度 value，1 恢复原色。',
				{
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
				},
			)
		}
		if (directive.op === 'shadow') {
			if (
				directive.target &&
				directive.mode &&
				!directive.asset &&
				!directive.slot
			)
				continue
			const message = '遮光指令只填写在场角色 target 和开关 mode（on 或 off）。'
			return artError<SceneDetails>(message, {
				chapterId: params.chapterId,
				sceneId: params.sceneId,
				directivesApplied: 0,
				sceneUpdated: false,
				plannedAssetIds: [],
				mergedExpressions: {},
				errorMessage: message,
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

	const eventPortrait = (id: string) => {
		const [owner, outfit] = id.split('/')
		const person = bible.character.find((c) => c.id === owner)
		return person && eventOnlyLook(person, outfit)
	}
	// 绘制按整章排队，当前场若整场替换，不能再借用将被删除的引用。
	const retainedRefs = newAssets.some((a) => a.pose)
		? new Set(
				ctx.project.database
					.prepare(
						'SELECT asset_id FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? AND scene_id<>?',
					)
					.all(
						ctx.workId,
						params.chapterId,
						params.replaceScene ? params.sceneId : '',
					)
					.map((row) => String(row.asset_id)),
			)
		: undefined
	const existingCandidates: ExistingAssetCandidate[] = [
		...existingRecords.map((record) => ({
			id: record.assetId,
			kind: record.kind,
			unavailable: record.status !== 'drawn' && record.status !== 'pending',
			pendingElsewhere:
				record.status === 'pending' &&
				record.metadata.chapterId !== undefined &&
				record.metadata.chapterId !== params.chapterId &&
				!retainedRefs?.has(record.assetId),
			pose: record.metadata.pose === true,
			continuity: record.metadata.continuity,
			base: record.baseAssetId ?? undefined,
			localEdit: !!record.metadata.localEdit,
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
				unavailable: entry.status !== 'drawn',
			})),
	].filter(
		(a) =>
			(a.kind !== 'character' && a.kind !== 'expression') ||
			!eventPortrait(a.id),
	)

	const errors = new Set<string>()
	const checkPortrait = (id: string) => {
		if (eventPortrait(id))
			errors.add(
				`${id} 只用于事件插画，不能登记立绘或表情。请在插画的 outfits 里指定造型。`,
			)
	}
	for (const asset of newAssets) {
		if (asset.kind === 'character' || asset.kind === 'expression') {
			checkPortrait(asset.id)
			if (asset.base) checkPortrait(asset.base)
		}
		if (
			asset.continuity &&
			asset.kind !== 'cg' &&
			(asset.kind !== 'expression' || asset.id.endsWith('/neutral'))
		)
			errors.add(
				`「${asset.id}」的现场状态只放在动作、表情或事件插画上，不写进通用底图。`,
			)
		if (!asset.outfits) continue
		for (const [owner, outfit] of Object.entries(asset.outfits)) {
			const person = bible.character.find((c) => c.id === owner)
			if (
				asset.kind !== 'cg' ||
				!asset.characters?.includes(owner) ||
				!person?.costumes?.some((c) => c.id === outfit)
			)
				errors.add(
					`${asset.id} 的 outfits 只能指定画中角色已登记的造型，请核对 ${owner}/${outfit}。`,
				)
		}
	}
	for (const { asset, op } of params.directives) {
		if (!asset || op === 'hide' || op === 'bg' || op === 'cg') continue
		checkPortrait(asset)
	}
	const rebased = rebaseExpressions(
		params,
		existingCandidates.map((a) => a.id),
		bible.character,
	)
	const combined = mergeSynonymousExpressions({
		...rebased,
		existingAssets: existingCandidates,
		bibleCharacters: bible.character,
	})
	validateLocalEdits(
		newAssets,
		existingRecords,
		ctx.viewedBackgrounds,
		combined.errors,
	)
	for (const id of Object.values(combined.appliedMerges)) checkPortrait(id)
	if (errors.size || combined.errors.length) {
		return artError<SceneDetails>([...errors, ...combined.errors].join(' '), {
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

	const warnings: string[] = []
	if (merged.skipped.length)
		warnings.push(`以下素材没有登记，已略过：${merged.skipped.join('、')}。`)
	const plannedAssetIds: string[] = []
	const cuts = new Map<string, Cut>()
	let saved: SceneDetails | undefined
	let reopen: ScenePlan['reopen']
	let returns: ScenePlan = {}
	let clearedDirectives = 0
	let appliedDirectives = 0
	let notes: string[] = []
	/** 演到这一场为止的各场，用来查当时穿的是哪套。 */
	let staged: Scene[] = []
	let performed = 0
	const arrange = merged.directives.length > 0 || params.replaceScene === true
	// 同一张待绘图重交时不再进新图清单；只允许原场次修订自己的委托。
	const revisions = existingRecords.flatMap((record) => {
		if (
			record.status !== 'pending' ||
			record.currentContent ||
			!record.metadata.planned ||
			record.metadata.chapterId !== params.chapterId ||
			record.metadata.sceneId !== params.sceneId
		)
			return []
		const previous = record.metadata.continuity as Cut | undefined
		const submitted = rebased.newAssets.find((a) => a.id === record.assetId)
		return submitted?.continuity || (previous && (submitted || arrange))
			? [{ record, previous, submitted }]
			: []
	})
	const hasCuts =
		revisions.length > 0 || merged.newAssets.some((a) => a.continuity)
	const visual = arrange || !!params.performances?.length
	let audioChanged = false
	let source = params.source
	if (
		params.verify ||
		params.aftermath ||
		params.priorReturns?.length ||
		visual ||
		hasCuts ||
		params.sound !== undefined ||
		params.music !== undefined
	) {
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
			const target = chapter.scenes[index]
			if ((params.verify || hasCuts) && !target)
				throw new Error('请核对现场状态所属的场景编号。')
			if (target) {
				// 章节通读不带作品的自定义标签。不能拿有解析错误的残稿覆盖原文。
				const parsed = target.diagnostics.some((d) => d.code.startsWith('E_'))
					? validateSceneScript(target.source, { customMarks: ctx.customMarks })
					: undefined
				const scenes = parsed?.scenes ?? target.parsed
				if (parsed?.errors.length || scenes.length !== 1)
					throw new Error('本场剧本无法完整读取，请先检查正文和自定义标签。')
				const baseScene = scenes[0]
				if (
					ctx.direction?.automatic &&
					!ctx.direction.canReplace(params.sceneId) &&
					params.replaceScene &&
					baseScene.lines.some((l) => l.type === 'action' && !isAudioAction(l))
				) {
					throw new Error(
						'本场已有画面调度，请保留原指令，不填 replaceScene，只补缺少的演出。',
					)
				}
				const placement = applyDirectivesToScene(
					baseScene,
					merged.directives,
					params.replaceScene === true,
				)
				const { scene: placed, misplaced } = placement
				appliedDirectives = placement.applied
				clearedDirectives = placement.cleared
				// 章节开头漏了背景会是黑屏：剧情连着，先接上一章末尾的画面。
				const opening =
					arrange && index === 0 && opensBlack(placed)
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
				const known = [...assets.values()]
				const changed =
					appliedDirectives > 0 || clearedDirectives > 0 || !!opening
				const picture = changed
					? prepareStageEdit(
							chapter.scenes.map((s) => s.parsed[0]),
							index,
							nextScene,
							known,
						)
					: baseScene
				const labeled = applyVoiceSources(
					picture,
					params.voiceSources,
					params.replaceScene,
					params.voiceSources?.length
						? withExtraSpeakers(
								Object.fromEntries(bible.character.map((c) => [c.id, c.name])),
								chapter.scenes.flatMap((s) => s.parsed),
								(id) => plannedAssetName(ctx.project, ctx.workId, id),
							)
						: undefined,
				)
				const arranged = setSceneAudio(labeled, params)
				audioChanged = arranged !== labeled
				if (visual) {
					staged = [
						...chapter.scenes.slice(0, index).map((s) => s.parsed[0]),
						arranged,
					]
					notes = stagingAdvice(
						stagingDoubts(
							arranged,
							castAfter(staged, known),
							undefined,
							speakersOnStage(staged, known),
							params.verify,
						),
						bible.character,
						arranged,
					)
					// 编号只写「某处/白天」，看不出画的是哪间房：把画面摆在场名旁边让导演核对。
					const pictured = backgroundPictures(ctx, arranged, merged.newAssets)
					if (pictured)
						notes.unshift(`「${arranged.title}」的背景画的是${pictured}。`)
				}
				if (arrange && index === 0 && opensBlack(placed))
					warnings.unshift(
						opening
							? '本章开头没写背景，已先接上一章末尾的画面，请核对地点。'
							: '本章开头没有背景，玩家会看到黑屏。',
					)
				if (misplaced)
					warnings.unshift(
						`${misplaced} 条指令的行号不在本场，已接在各自前一条指令后面，请核对位置。`,
					)
				const original = target.source
				let formatted =
					changed || arranged !== picture ? formatScript([arranged]) : original
				let selection: SceneSelection | undefined
				const select = () =>
					(selection ??= selectScene(
						ctx,
						chapter,
						index,
						arranged,
						formatted,
						assets,
					))
				const cast = (id: string) =>
					merged.newAssets.find((a) => a.id === id)?.characters ??
					existingRecords.find((a) => a.assetId === id)?.depicts?.characters ??
					registered.get(id)?.depicts?.characters
				if (hasCuts) {
					const lines =
						select()?.lines.filter((l) => l.line.type === 'text') ?? []
					const scene = sceneContinuity(lines, cast)
					for (const asset of merged.newAssets) {
						if (asset.continuity)
							cuts.set(asset.id, scene.bind(asset.id, asset.continuity))
					}
					for (const { record, previous, submitted } of revisions) {
						const id = record.assetId
						if (submitted?.continuity)
							cuts.set(id, scene.bind(id, submitted.continuity))
						else if (!submitted && previous && scene.unchanged(previous))
							cuts.set(id, previous)
					}
				}
				if (params.performances?.length) {
					const result = await performScene(
						ctx,
						select,
						assets,
						existingRecords,
						params.performances,
						warnings,
					)
					if (result) {
						formatted = result.source
						performed = result.count
						selection = undefined
					}
				}
				if (params.verify)
					notes.push(
						...verifyShots(
							params.sceneId,
							select(),
							params.changes ?? [],
							params,
							cast,
							params.narration,
						),
					)
				if (
					params.aftermath ||
					params.priorReturns?.length ||
					(params.plan && arrange)
				) {
					const poses = new Set(
						[...existingCandidates, ...merged.newAssets]
							.filter((a) => a.pose)
							.map((a) => a.id),
					)
					returns = verifyReturns(
						ctx,
						chapter,
						index,
						formatted,
						assets,
						select,
						cast,
						poses,
						merged.directives,
						params,
						params.priorReturns ?? [],
						params.plan?.changes ?? params.changes ?? [],
					)
				}
				source = formatted
				signal?.throwIfAborted()
				if (formatted !== original) {
					if (visual && params.plan)
						reopen = verifyFollowing(
							ctx,
							chapter,
							index,
							formatted,
							assets,
							cast,
							params.plan,
						)
					await saveSceneScript(ctx.project, {
						ref,
						expectedRevision: chapter.chapterRecord?.revision,
						sceneId: params.sceneId,
						source: formatted,
						actor: ctx.role,
						customMarks: ctx.customMarks,
						assignLineIds: true,
						signal,
						onRecord: ({ revision }) => {
							saved = record(true, revision)
						},
					})
					// 沿用原章的分离稿只写快照，不走正式稿的 onRecord。
					saved ??= ctx.project.store.runInTransaction(() => record(true))
				}
			}
		} catch (error) {
			if (
				error instanceof DomainScriptError &&
				(error.code === 'scene_not_found' || error.code === 'chapter_not_found')
			) {
				if (ctx.direction || hasCuts) throw error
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

	// 舞台、待绘素材及这场的执行回执必须同时提交；空指令也留下显式交付。
	function record(
		sceneUpdated: boolean,
		revision = ctx.project.store.getChapter(
			ctx.workId,
			params.chapterId,
		)?.revision,
	) {
		for (const { record, previous } of revisions) {
			const continuity = cuts.get(record.assetId)
			if (isDeepStrictEqual(previous, continuity)) continue
			const current = ctx.project.store.getAsset(ctx.workId, record.assetId)
			if (
				current?.revision !== record.revision ||
				current.status !== 'pending' ||
				current.currentContent ||
				current.metadata.chapterId !== params.chapterId ||
				current.metadata.sceneId !== params.sceneId
			)
				throw new Error('待绘素材已变动，请重新读取本场再提交。')
			ctx.project.store.upsertAsset({
				...current,
				revision: current.revision + 1,
				metadata: { ...current.metadata, continuity },
			})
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
			const inferredBase =
				requestedBase === asset.id ? undefined : requestedBase
			signal?.throwIfAborted()
			ctx.project.store.upsertAsset({
				workId: ctx.workId,
				assetId: asset.id,
				kind:
					asset.kind === 'location' && inferredBase ? 'variant' : asset.kind,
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
					...(asset.pose ? { pose: true } : {}),
					...(asset.continuity ? { continuity: cuts.get(asset.id) } : {}),
					...(resolvedCharacterId ? { characterId: resolvedCharacterId } : {}),
					...(resolvedOutfitId ? { outfitId: resolvedOutfitId } : {}),
					...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
					name: asset.name,
					description: asset.description,
					...(asset.localEdit ? { localEdit: asset.localEdit } : {}),
					...(asset.kind === 'cg'
						? { outfits: { ...wornAt(asset.id), ...asset.outfits } }
						: {}),
					...(asset.reason ? { reason: asset.reason } : {}),
					chapterId: params.chapterId,
					sceneId: params.sceneId,
				},
			})
			plannedAssetIds.push(asset.id)
		}
		const details: SceneDetails = {
			chapterId: params.chapterId,
			sceneId: params.sceneId,
			directivesApplied: sceneUpdated ? appliedDirectives + performed : 0,
			sceneUpdated,
			plannedAssetIds,
			mergedExpressions: merged.appliedMerges,
			lineKeys: source ? visibleLineKeys(source) : undefined,
			decisions: params.decisions,
			offscreen: params.offscreen,
			...returns,
			reopen: returns.reopen ? [...(reopen ?? []), ...returns.reopen] : reopen,
			...(warnings.length
				? { warning: `场景 ${params.sceneId}：${warnings.join('')}` }
				: {}),
		}
		onSaved?.(details, revision)
		return details
	}
	saved ??= ctx.project.store.runInTransaction(() => record(false))
	const mergedCount = Object.keys(merged.appliedMerges).length
	const textSummary = [
		`场景 ${params.sceneId} 已排好：`,
		saved.sceneUpdated && (appliedDirectives || clearedDirectives)
			? params.replaceScene === true
				? `已清除 ${clearedDirectives} 条旧舞台指令，写入 ${appliedDirectives} 条；`
				: `已写入 ${appliedDirectives} 条舞台指令；`
			: `已校验 ${merged.directives.length} 条舞台指令；`,
		performed ? `添加 ${performed} 处动作；` : '',
		audioChanged ? '已更新场景声音；' : '',
		`登记待绘制资产 ${plannedAssetIds.length} 项；`,
		mergedCount > 0 ? `自动/显式合并同义表情 ${mergedCount} 处。` : '',
		...warnings,
		...notes,
	]
		.filter(Boolean)
		.join('')

	return {
		content: [{ type: 'text', text: textSummary }],
		details: saved,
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
			'校验并写入指定场次的舞台调度，自动合并同义表情并登记待绘制的美术资产。',
		parameters: artDirectSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(toolCallId, { chapterId, scenes: input, summary }, signal) {
			const none = {
				chapterId,
				summary,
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
			const { direction } = ctx
			if (!summary.trim())
				return artError<ArtDirectDetails>(
					'请用一两句话说明本次的演出重点。',
					none,
				)
			if (direction && direction.chapterId !== chapterId)
				return artError<ArtDirectDetails>('请只提交本次交办的章节。', none)
			const [script, bible, tracks] = await Promise.all([
				readChapterScripts(ctx.project, {
					volumeId: ctx.volumeId,
					workId: ctx.workId,
					chapterId,
				}).then(
					(chapter) => chapter.scenes,
					(error) => {
						if (error instanceof DomainScriptError) return []
						throw error
					},
				),
				resolveInheritedBible(ctx.project, workScope(ctx)),
				input.some(({ music }) => music !== undefined && music !== 'none')
					? readMusicCatalogue(ctx.project, ctx.volumeId, ctx.workId)
					: undefined,
			])
			const requested =
				direction && !direction.revising
					? input.filter(({ sceneId }) => direction.remaining.has(sceneId))
					: input
			if (!requested.length)
				return artError<ArtDirectDetails>(
					'没有待交付的目标场次，请核对场景编号。',
					none,
				)
			const scenes = useSpeakerIds(
				requested,
				script.flatMap((s) => s.parsed),
				bible.character,
				ctx.project.store.listAssets(ctx.workId).map((a) => a.assetId),
			)
			const automatic = direction && direction.automatic !== false
			const plan = readVisiblePlan(
				ctx.project,
				ctx.workId,
				chapterId,
				script.map(({ sceneId, source }) => ({ sceneId, nvs: source })),
			)
			const changes = Map.groupBy(plan.changes, (c) => c.sceneId)
			const narration = Map.groupBy(plan.narration, (n) => n.sceneId)
			const scripts = new Map(
				script.map((s, i) => [s.sceneId, { ...s, index: i }]),
			)
			if (automatic) {
				scenes.sort(
					(a, b) =>
						(scripts.get(a.sceneId)?.index ?? Infinity) -
						(scripts.get(b.sceneId)?.index ?? Infinity),
				)
				allocateShots(scenes, scripts)
			}
			const { results, batch, checkpoint, record } = directReceipt(
				ctx,
				toolCallId,
				chapterId,
				summary,
				scenes,
			)
			// 补交时即使模型重发整批，也不再写已交付场次。创作者插话和整章复查可重排。
			const targets = new Set(
				script.filter((s) => s.parsed.length).map((s) => s.sceneId),
			)
			try {
				for (const scene of scenes) {
					signal?.throwIfAborted()
					const { sceneId, sound, music } = scene
					let errorMessage: string | undefined
					if (
						(direction || sound !== undefined || music !== undefined) &&
						!targets.has(sceneId)
					)
						errorMessage = '本章没有这个场景。'
					else if (
						direction &&
						!direction.revising &&
						!direction.remaining.has(sceneId)
					)
						errorMessage = '此场已交付，不重复写入。'
					else if (
						sound !== undefined &&
						sound !== 'none' &&
						!ambientSounds.includes(sound)
					)
						errorMessage = '请从环境声清单中选择，或填 none 停止。'
					else if (
						music !== undefined &&
						music !== 'none' &&
						!tracks?.some((track) => track.id === music)
					)
						errorMessage = '本作配乐清单里没有这首曲目，请核对编号或省略配乐。'
					if (errorMessage) {
						record(
							artError<SceneDetails>(errorMessage, {
								chapterId,
								directivesApplied: 0,
								sceneUpdated: false,
								plannedAssetIds: [],
								mergedExpressions: {},
								sceneId,
								errorMessage,
							}),
						)
						continue
					}
					const target = scripts.get(sceneId)
					const facts = changes.get(sceneId)
					const preserve =
						!scene.replaceScene &&
						!scene.directives.length &&
						(!!scene.voiceSources?.length ||
							(!scene.decisions && !scene.offscreen && !automatic))
					const verify = !!(
						scene.decisions?.length ||
						scene.voiceSources?.length ||
						scene.offscreen?.length ||
						(automatic &&
							(facts?.length ||
								narration.has(sceneId) ||
								target?.parsed[0]?.lines.some(
									(l) => l.type === 'text' && l.speaker,
								)))
					)
					const result = await directScene(
						ctx,
						{
							...scene,
							chapterId,
							changes: facts,
							narration: narration.get(sceneId),
							plan: automatic ? plan : undefined,
							priorReturns: plan.aftermath,
							verify,
							source: target?.source,
							...(preserve && {
								decisions:
									scene.decisions ??
									plan.decisions
										.filter((d) => d.sceneId === sceneId)
										.map(({ sceneId: _, ...d }) => d),
								offscreen:
									scene.offscreen ??
									plan.offscreen
										.filter((v) => v.sceneId === sceneId)
										.map(({ sceneId: _, ...v }) => v),
							}),
						},
						signal,
						checkpoint,
					)
					record(result)
					if (
						!result.isError &&
						direction &&
						(result.details.aftermath || plan.aftermath)
					) {
						plan.aftermath = [
							...(plan.aftermath ?? []).filter((p) => p.sceneId !== sceneId),
							...(result.details.aftermath ?? []),
						]
					}
				}
			} finally {
				if (
					direction?.revising &&
					results.length > 0 &&
					results.length < scenes.length
				)
					direction.interruptRevision(
						scenes.slice(results.length).map((s) => s.sceneId),
					)
			}
			const failed = results.filter((r) => r.isError)
			const details = batch(
				results.map((r) => r.details),
				ctx.project.store.getChapter(ctx.workId, chapterId)?.revision,
			)
			const text = results.map(feedback).join('\n')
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
							failed.length && '请改正并补交没有写入的场景。',
							...[...(direction?.reopened ?? [])].map(
								([id, message]) => `前场调度改变，请补交场景 ${id}：${message}`,
							),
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
					value: !details.sceneUpdated
						? '已校验，未写入新指令'
						: details.directivesApplied
							? `${details.directivesApplied} 条（已写入脚本）`
							: '场景已更新',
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
				title: details.scenes.some((scene) => scene.errorMessage)
					? '舞台调度部分写入'
					: '舞台调度规划完成',
				summary: sanitizeCardText(details.summary),
				fields,
			}
		},
	})
	return artDirect
}
