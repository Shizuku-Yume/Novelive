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
import { formatScript, prepareStageEdit } from '@novelive/format/script'
import {
	defineCrewTool,
	sanitizeCardText,
	type UiCardField,
} from '../../../agent-runtime'
import {
	assetCardLabel,
	chapterDisplayLabel,
	resolveInheritedAssetRegistry,
	sceneDisplayLabel,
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
import type { ArtToolsContext, ExistingAssetCandidate } from './types'

const directiveItemSchema = obj({
	afterLineId: str({
		description:
			'锚点行号：填 "" 表示场景开头（第一句之前）；否则填 script_read_chapter 返回的剧本行尾 4 位十六进制编号（如 "a1b2" 或 "#a1b2"），不要填台词或旁白正文。',
	}),
	op: oneOf(['bg', 'show', 'hide', 'face', 'costume', 'cg'] as const),
	asset: opt(str()),
	slot: opt(oneOf(['left', 'center', 'right'] as const)),
	target: opt(str()),
})

const plannedAssetItemSchema = obj({
	characterId: opt(str({ minLength: 1 })),
	locationId: opt(str({ minLength: 1 })),
	id: str({ minLength: 1 }),
	kind: oneOf([
		'character',
		'expression',
		'location',
		'variant',
		'cg',
	] as const),
	description: str({ minLength: 1 }),
	reason: opt(str()),
	base: opt(str({ minLength: 1 })),
})

const artDirectSchema = obj({
	chapterId: str({ minLength: 1 }),
	sceneId: str({ minLength: 1 }),
	directives: arr(directiveItemSchema),
	replaceScene: opt(bool()),
	newAssets: opt(arr(plannedAssetItemSchema)),
	merges: opt(map(str({ minLength: 1 }))),
})

type ArtDirectArgs = Static<typeof artDirectSchema>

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

interface ArtDirectDetails {
	chapterId: string
	sceneId: string
	directivesApplied: number
	sceneUpdated: boolean
	plannedAssetIds: string[]
	mergedExpressions: Record<string, string>
	errorMessage?: string
}

export function createArtDirectTool(ctx: ArtToolsContext) {
	const artDirect = defineCrewTool<typeof artDirectSchema, ArtDirectDetails>({
		name: 'art_direct',
		label: '舞台调度与资产规划',
		description:
			'仅限分镜导演调用：校验并写入场景舞台调度指令，自动合并同义表情并登记待绘制的美术资产清单。默认在原有指令后追加；整场重排或返工时必须传 replaceScene: true 整体替换该场旧指令（此时 directives 为空可清空本场调度），不要在已有指令上重复追加。',
		parameters: artDirectSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: ArtDirectArgs, signal) {
			if (ctx.role !== 'director') {
				return artError<ArtDirectDetails>(
					`权限不足：舞台调度与资产规划仅限分镜导演执行，当前角色为「${roleDisplayName(ctx.role)}」。`,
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

			const newAssets = params.newAssets ?? []
			for (const asset of newAssets) {
				const idError = validatePlannedAssetId(asset.id, asset.kind)
				if (idError) {
					return artError<ArtDirectDetails>(idError, {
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
					return artError<ArtDirectDetails>(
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
					return artError<ArtDirectDetails>(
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
					return artError<ArtDirectDetails>(
						'舞台指令 @hide 缺少必填参数 target。',
						{
							chapterId: params.chapterId,
							sceneId: params.sceneId,
							directivesApplied: 0,
							sceneUpdated: false,
							plannedAssetIds: [],
							mergedExpressions: {},
							errorMessage: '舞台隐藏指令缺少必填的目标参数。',
						},
					)
				}
				if (directive.op !== 'hide' && !directive.asset) {
					return artError<ArtDirectDetails>(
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
					.filter(
						(entry) => !existingRecords.some((r) => r.assetId === entry.id),
					)
					.map((entry) => ({
						id: entry.id,
						kind: entry.type,
					})),
			]

			const merged = mergeSynonymousExpressions({
				directives: params.directives,
				newAssets,
				explicitMerges: params.merges,
				existingAssets: existingCandidates,
				bibleCharacters: bible.character,
			})
			if (merged.errors.length > 0) {
				return artError<ArtDirectDetails>(merged.errors.join(' '), {
					chapterId: params.chapterId,
					sceneId: params.sceneId,
					directivesApplied: 0,
					sceneUpdated: false,
					plannedAssetIds: [],
					mergedExpressions: {},
				})
			}

			let sceneUpdated = false
			let clearedDirectives = 0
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
							clearedDirectives =
								baseScene.lines.length - sourceScene.lines.length
						const nextScene = applyDirectivesToScene(
							sourceScene,
							merged.directives,
							params.replaceScene === true,
						)
						const assets = new Map(
							inheritedRegistry.registry.entries.map((entry) => [
								entry.id,
								entry,
							]),
						)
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
						(error.code === 'scene_not_found' ||
							error.code === 'chapter_not_found')
					) {
						sceneUpdated = false
					} else {
						const msg = translateArtError(error, '写入场景调度指令时发生异常。')
						return artError<ArtDirectDetails>(msg, {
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

			const plannedAssetIds: string[] = []
			for (const asset of merged.newAssets) {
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
					metadata: {
						planned: true,
						...(resolvedCharacterId
							? { characterId: resolvedCharacterId }
							: {}),
						...(resolvedOutfitId ? { outfitId: resolvedOutfitId } : {}),
						...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
						description: asset.description,
						...(asset.reason ? { reason: asset.reason } : {}),
						chapterId: params.chapterId,
						sceneId: params.sceneId,
					},
				})
				plannedAssetIds.push(asset.id)
			}

			const mergedCount = Object.keys(merged.appliedMerges).length
			const textSummary = [
				`已完成场景「${params.chapterId}/${params.sceneId}」调度规划：`,
				sceneUpdated
					? params.replaceScene === true
						? `已清除 ${clearedDirectives} 条旧舞台指令，写入 ${merged.directives.length} 条；`
						: `已写入 ${merged.directives.length} 条舞台指令；`
					: `已校验 ${merged.directives.length} 条舞台指令；`,
				`登记待绘制资产 ${plannedAssetIds.length} 项；`,
				mergedCount > 0 ? `自动/显式合并同义表情 ${mergedCount} 处。` : '',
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
					value: `${chapterDisplayLabel(ctx.project, ctx.workId, details.chapterId)} / ${sceneDisplayLabel(details.sceneId)}`,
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
										.map((assetId) => assetCardLabel(assetId))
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
									`${assetCardLabel(from)} → ${assetCardLabel(to)}`,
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
