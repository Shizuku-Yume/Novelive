import { createHash } from 'node:crypto'
import {
	arr,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import type { Style } from '@novelive/format/model'
import {
	AgentRuntimeError,
	defineCrewTool,
	isContentPolicyMessage,
	sanitizeCardText,
	type UiCard,
} from '../../../agent-runtime'
import type { ContentRef } from '../../../contract/refs'
import {
	assetCandidateDisplayLabel,
	assetCardLabel,
	assetCardLabelNamesFromBible,
	contentRefForBytes,
	currentAttempt,
	type FrozenInput,
	getAssetCandidate,
	getAttempt,
	listAssetReferences,
	primaryStyle,
	registerPainterCandidate,
	trackImageRequest,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import {
	approvedPaint,
	imageDeliveryCheckpoint,
	pendingStyleImageDeliveryKey,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../domain/execution'
import { type AssetKind, DomainProjectError } from '../../../domain/project'
import { roleDisplayName } from '../crew-sync'
import { assetPrefixOf, validatePaintAssetId } from './directives'
import { artError, translateArtError } from './errors'
import {
	defaultAssetFilePath,
	manualPaintBase,
	readOptionalProjectBytes,
	resolveLocationBaseAssetId,
	workScope,
} from './helpers'
import {
	buildAppearanceLock,
	compileArtPrompt,
	stripNegativePhrasing,
} from './prompt'
import { runDeterministicImageChecks } from './technical-check'
import type {
	ArtImageRenderRequest,
	ArtImageRenderResult,
	ArtPaintReference,
	ArtPromptInput,
	ArtToolsContext,
} from './types'

const DEFAULT_PORTRAIT_DIMENSIONS = { width: 1024, height: 1536 } as const
const DEFAULT_LANDSCAPE_DIMENSIONS = { width: 1920, height: 1080 } as const

const EXPLICIT_NEGATIVE_HEADER_RE =
	/(?:^|\n|\s)(?:negative\s*prompt\s*:|负面提示词\s*[:：]|反向提示词\s*[:：]|--no\s+)/i

const artPaintSchema = obj({
	assetId: str({ minLength: 1 }),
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
	retryNote: opt(str()),
	quality: opt(oneOf(['standard', 'hd'] as const)),
})

type ArtPaintArgs = Static<typeof artPaintSchema>

interface ArtPaintDetails {
	assetId: string
	assetLabel?: string
	versionId?: string
	width?: number
	height?: number
	checkPassed: boolean
	desensitizationRequired?: boolean
	unsupported?: boolean
	requestUncertain?: boolean
	retryExhausted?: boolean
	localDeliveryPending?: boolean
	issue?: string
	referenceCount: number
	errorMessage?: string
}

function selectStyleRefsForKind(
	style: Style | undefined,
	kind: ArtPromptInput['kind'],
	limit: number,
): ArtPaintReference[] {
	const refs = style?.references ?? []
	if (refs.length === 0) {
		return []
	}
	const wantedAssetType =
		kind === 'character' || kind === 'expression'
			? 'sprite'
			: kind === 'location' || kind === 'variant'
				? 'scene'
				: kind === 'cg'
					? 'cg'
					: undefined

	const matching = wantedAssetType
		? refs.filter((ref) => !ref.assetType || ref.assetType === wantedAssetType)
		: refs
	const pool = matching.length > 0 ? matching : refs

	// 主视觉优先作为第一张风格参考，其余补充风格参考紧随其后（默认最多 3 张：主视觉 + 2 张补充参考）
	const sorted = [...pool].sort((a, b) => {
		const aIsMain =
			a.path.includes('main-visual') || a.description.includes('主视觉')
		const bIsMain =
			b.path.includes('main-visual') || b.description.includes('主视觉')
		return Number(bIsMain) - Number(aIsMain)
	})

	return sorted.slice(0, limit).map((ref) => ({
		path: ref.path,
		role: 'style',
		label: ref.description,
	}))
}

type StyleSnapshot = {
	selectByKind?: boolean
	style: Style | null
	references: { source: string; data: string }[]
}

async function readFrozenBytes(ctx: ArtToolsContext, ref: ContentRef) {
	const bytes = await ctx.project.readFile(ref.path)
	if (contentRefForBytes(ref.path, bytes).contentId !== ref.contentId)
		throw new DomainProjectError(
			'invalid_document',
			'原绘制的参考资料与快照不一致。',
		)
	return bytes
}

// 并行绘制可能共用同一份快照。只锁定该文件的检查与写入，避免重复替换。
function savePaintInput(
	ctx: ArtToolsContext,
	path: string,
	bytes: Buffer,
	signal?: AbortSignal,
) {
	return ctx.project.locks.withLock(`paint-input:${path}`, async () => {
		signal?.throwIfAborted()
		if (!(await ctx.project.exists(path)))
			await ctx.project.writeFile(path, bytes, signal)
	})
}

async function saveStyleSnapshot(
	ctx: ArtToolsContext,
	style: Style | undefined,
	refs: ArtPaintReference[],
	signal?: AbortSignal,
) {
	const snapshot = Buffer.from(
		JSON.stringify({
			style: style ?? null,
			references: refs.flatMap((ref) =>
				ref.role === 'style' && ref.bytes
					? [{ source: ref.path, data: ref.bytes.toString('base64') }]
					: [],
			),
		} satisfies StyleSnapshot),
	)
	const prefix = `volumes/${ctx.volumeId}/works/${ctx.workId}/inputs/image-style`
	const ref = contentRefForBytes(prefix, snapshot)
	ref.path = `${prefix}/${ref.contentId}.json`
	await savePaintInput(ctx, ref.path, snapshot, signal)
	return ref
}

export function createArtPaintTool(ctx: ArtToolsContext) {
	const artPaint = defineCrewTool<typeof artPaintSchema, ArtPaintDetails>({
		name: 'art_paint',
		label: '绘制美术候选图',
		description:
			'仅限原画师调用：单次全流程执行参考图组装、设定色锁拼装、调用生图引擎、技术合规校验并写入候选版本。',
		parameters: artPaintSchema,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params: ArtPaintArgs, signal) {
			if (ctx.role !== 'painter') {
				return artError<ArtPaintDetails>(
					`权限不足：美术出图仅限原画师执行，当前角色为「${roleDisplayName(ctx.role)}」。`,
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
					},
				)
			}

			if (!ctx.imageEngine) {
				return artError<ArtPaintDetails>(
					'当前会话未挂载出图引擎，无法生成美术资产。',
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
					},
				)
			}

			const slotInputs = [
				params.subject,
				params.pose,
				params.camera ?? '',
				params.lighting ?? '',
				params.mood,
				params.expressionCue ?? '',
			]
			if (slotInputs.some((slot) => EXPLICIT_NEGATIVE_HEADER_RE.test(slot))) {
				return artError<ArtPaintDetails>(
					'绘制槽位中不得包含负面提示词指令（如 negative prompt / 负面提示词），请改用正面画面描述。',
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage:
							'绘制描述中不得包含负面提示词指令，请改用正面画面描述。',
					},
				)
			}
			if (
				stripNegativePhrasing(params.subject).length === 0 ||
				stripNegativePhrasing(params.pose).length === 0 ||
				stripNegativePhrasing(params.mood).length === 0
			) {
				return artError<ArtPaintDetails>(
					'剔除否定表述后主体、动作或氛围槽位为空，请补充明确的正面视觉描述。',
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
					},
				)
			}
			const existingAsset = ctx.project.store.getAsset(
				ctx.workId,
				params.assetId,
			)
			const session = ctx.project.store.getSession(ctx.sessionId)
			const attempt = currentAttempt(ctx.project, ctx.workId, params.assetId)
			// 同一制作尝试只发一张。显式重试会带入它获准接续的原请求键。
			if (
				attempt &&
				getAttempt(ctx.project, ctx.workId, attempt.attemptId).requestKey !==
					attempt.requestKey
			)
				return artError<ArtPaintDetails>(
					'本次绘制已发过图片请求，不重复出图。',
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
					},
				)
			const retry = attempt
				? undefined
				: approvedPaint(ctx.project, ctx.workId, ctx.sessionId, params.assetId)
			const frozen: Partial<FrozenInput> | undefined =
				attempt?.input ?? retry?.input
			// 派生图的类型和基准由计划与本次冻结输入决定，不能随工具参数漂移。
			let resolvedBaseAssetId =
				frozen?.baseAssetId ?? existingAsset?.baseAssetId ?? params.baseAssetId
			if (resolvedBaseAssetId === params.assetId)
				resolvedBaseAssetId = undefined
			if (
				existingAsset?.kind === 'variant' ||
				existingAsset?.kind === 'expression'
			) {
				if (params.kind !== existingAsset.kind)
					params = { ...params, kind: existingAsset.kind }
			} else if (params.kind === 'location' && resolvedBaseAssetId) {
				params = { ...params, kind: 'variant' }
			}
			const idError = validatePaintAssetId(params.assetId, params.kind)
			if (idError) {
				return artError<ArtPaintDetails>(idError, {
					assetId: params.assetId,
					checkPassed: false,
					referenceCount: 0,
					errorMessage: idError,
				})
			}

			const [firstSeg, secondSeg] = params.assetId.split('/')
			let resolvedCharacterId: string | undefined
			let resolvedOutfitId: string | undefined
			let resolvedLocationId: string | undefined
			let resolvedChapterId: string | undefined

			if (params.kind === 'character' || params.kind === 'expression') {
				if (params.characterId && params.characterId !== firstSeg) {
					const msg = `角色编号「${params.characterId}」与资产编号「${params.assetId}」首段「${firstSeg}」不一致。`
					return artError<ArtPaintDetails>(msg, {
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage: '角色编号与资产编号首段不一致。',
					})
				}
				if (params.outfitId && params.outfitId !== secondSeg) {
					const msg = `造型编号「${params.outfitId}」与资产编号「${params.assetId}」次段「${secondSeg}」不一致。`
					return artError<ArtPaintDetails>(msg, {
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage: '造型编号与资产编号次段不一致。',
					})
				}
				resolvedCharacterId =
					params.characterId ??
					(typeof existingAsset?.metadata.characterId === 'string'
						? existingAsset.metadata.characterId
						: undefined) ??
					firstSeg
				resolvedOutfitId =
					params.outfitId ??
					(typeof existingAsset?.metadata.outfitId === 'string'
						? existingAsset.metadata.outfitId
						: undefined) ??
					secondSeg
			} else if (params.kind === 'location' || params.kind === 'variant') {
				if (params.locationId && params.locationId !== firstSeg) {
					const msg = `地点编号「${params.locationId}」与资产编号「${params.assetId}」首段「${firstSeg}」不一致。`
					return artError<ArtPaintDetails>(msg, {
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage: '地点编号与资产编号首段不一致。',
					})
				}
				resolvedLocationId =
					params.locationId ??
					(typeof existingAsset?.metadata.locationId === 'string'
						? existingAsset.metadata.locationId
						: undefined) ??
					firstSeg
			} else if (params.kind === 'cg') {
				resolvedChapterId =
					params.chapterId ??
					(typeof existingAsset?.metadata.chapterId === 'string'
						? existingAsset.metadata.chapterId
						: undefined) ??
					frozen?.chapterId ??
					(session?.anchorKind === 'chapter' ? session.anchorId : undefined)
				if (!resolvedChapterId) {
					const msg =
						'绘制事件 CG 必须归属具体章节：请在章节会话中绘制，或传入有效的 chapterId。'
					return artError<ArtPaintDetails>(msg, {
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage: msg,
					})
				}
				if (!ctx.project.store.getChapter(ctx.workId, resolvedChapterId)) {
					const msg = `找不到章节「${resolvedChapterId}」，请传入当前作品中已存在的章节编号。`
					return artError<ArtPaintDetails>(msg, {
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage: '找不到事件 CG 所属的章节，请核对章节编号。',
					})
				}
				resolvedCharacterId = params.characterId
				resolvedLocationId = params.locationId
			}

			const bible = await resolveInheritedBible(ctx.project, workScope(ctx))
			const snapshot: StyleSnapshot | undefined = frozen?.styleSnapshotRef
				? JSON.parse(
						(await readFrozenBytes(ctx, frozen.styleSnapshotRef)).toString(
							'utf8',
						),
					)
				: undefined
			const styleEntry = snapshot
				? (snapshot.style ?? undefined)
				: bible.style[0]
			const styleRef = snapshot
				? (frozen?.styleRef ?? null)
				: params.kind === 'main-visual'
					? null
					: (primaryStyle(ctx.project, ctx.workId)?.currentContent ?? null)
			const styleText = styleEntry
				? [styleEntry.description, styleEntry.supplement?.trim()]
						.filter(Boolean)
						.join('\n')
				: ''

			const derived = params.kind === 'expression' || params.kind === 'variant'
			const transparent =
				params.kind === 'character' || params.kind === 'expression'
			const target = transparent
				? (ctx.targetDimensions?.portrait ?? DEFAULT_PORTRAIT_DIMENSIONS)
				: (ctx.targetDimensions?.landscape ?? DEFAULT_LANDSCAPE_DIMENSIONS)

			const character = resolvedCharacterId
				? bible.character.find((item) => item.id === resolvedCharacterId)
				: undefined
			const location = resolvedLocationId
				? bible.location.find((item) => item.id === resolvedLocationId)
				: undefined
			const assembledRefs: ArtPaintReference[] = []
			const limit = (await ctx.imageEngine.getReferenceLimit?.()) ?? Infinity
			// 推断或指定的基准、用户选定的原候选与指定参考附件是必选参考，先占模型上限；
			// 剩余槽位才分配给画风等可选参考，可选回退不得挤占必选。
			const sourceCandidate = frozen?.sourceCandidateId
				? getAssetCandidate(ctx.project, frozen.sourceCandidateId)
				: undefined
			if (
				frozen?.sourceCandidateId &&
				(!sourceCandidate ||
					sourceCandidate.workId !== ctx.workId ||
					sourceCandidate.assetId !== params.assetId ||
					sourceCandidate.state !== 'pending')
			)
				throw new Error('候选来源已变更。')
			const designatedRefs = listAssetReferences(
				ctx.project,
				ctx.workId,
				params.assetId,
			).filter(
				(ref) =>
					!frozen?.referenceIds ||
					frozen.referenceIds.includes(ref.referenceId),
			)
			const requiredCount =
				(derived || resolvedBaseAssetId ? 1 : 0) +
				(sourceCandidate ? 1 : 0) +
				designatedRefs.length
			if (requiredCount > limit)
				throw new DomainProjectError(
					'invalid_document',
					`本次绘制需要 ${requiredCount} 张必选参考图，超出当前模型 ${limit} 张参考上限，请减少指定的候选或参考附件。`,
				)
			const styleLimit = Math.min(
				ctx.maxStyleReferences ?? 3,
				3,
				Math.max(0, limit - requiredCount),
			)

			// 换装也要冻结实际送绘的身份参考，不能等候选返回后再读取当前版本。
			let baseImage: ArtPaintReference | undefined

			if (derived || resolvedBaseAssetId) {
				const baseAssetId =
					resolvedBaseAssetId ??
					(params.kind === 'expression'
						? `${assetPrefixOf(params.assetId)}/neutral`
						: resolveLocationBaseAssetId(
								ctx.project,
								ctx.workId,
								params.assetId.split('/')[0],
							))
				if (baseAssetId === params.assetId)
					throw new DomainProjectError(
						'invalid_document',
						'派生图不能引用自身作为基准。',
					)
				resolvedBaseAssetId = baseAssetId
				const baseRecord = ctx.project.store.getAsset(ctx.workId, baseAssetId)
				const baseSnapshot = frozen?.baseRef
				const basePath =
					baseSnapshot?.path ??
					baseRecord?.filePath ??
					defaultAssetFilePath(ctx.volumeId, ctx.workId, baseAssetId)
				const baseBytes = baseSnapshot
					? await readFrozenBytes(ctx, baseSnapshot)
					: await readOptionalProjectBytes(ctx.project, basePath)
				if (!baseBytes) {
					return artError<ArtPaintDetails>(
						`未找到基准资产「${baseAssetId}」的图像文件，请先完成基准图绘制。`,
						{
							assetId: params.assetId,
							checkPassed: false,
							referenceCount: 0,
							errorMessage: `未找到基准图「${assetCardLabel(baseAssetId, assetCardLabelNamesFromBible(bible))}」的图像文件，请先完成基准图绘制。`,
						},
					)
				}
				baseImage = {
					path: basePath,
					role: derived ? 'base' : 'identity',
					label: derived
						? `${baseAssetId} base image`
						: `${baseAssetId} identity reference`,
					bytes: baseBytes,
				}
			}
			if (!derived) {
				if (snapshot) {
					const sources = selectStyleRefsForKind(
						styleEntry,
						params.kind,
						styleLimit,
					)
					const selected = snapshot.selectByKind
						? sources.flatMap((r) =>
								snapshot.references.filter((ref) => ref.source === r.path),
							)
						: snapshot.references
					for (const { source, data } of selected.slice(0, styleLimit)) {
						const styleRef = styleEntry?.references?.find(
							(ref) => ref.path === source,
						)
						if (!styleRef)
							throw new DomainProjectError(
								'invalid_document',
								'原绘制快照中的画风参考不完整。',
							)
						assembledRefs.push({
							path: source,
							role: 'style',
							label: styleRef.description,
							bytes: Buffer.from(data, 'base64'),
						})
					}
				} else {
					const styleRefs = selectStyleRefsForKind(
						styleEntry,
						params.kind,
						styleLimit,
					)
					for (const ref of styleRefs) {
						const bytes = await readOptionalProjectBytes(ctx.project, ref.path)
						if (bytes) {
							assembledRefs.push({ ...ref, bytes })
						}
					}
				}
				if (
					character?.references?.[0] &&
					assembledRefs.length + requiredCount < limit
				) {
					const idRef = character.references[0]
					const bytes = await readOptionalProjectBytes(ctx.project, idRef.path)
					if (bytes) {
						assembledRefs.push({
							path: idRef.path,
							role: 'identity',
							label: `${character.id} character design reference`,
							bytes,
						})
					}
				}
				if (
					params.kind === 'cg' &&
					location &&
					assembledRefs.length + requiredCount < limit
				) {
					const baseLocationId = resolveLocationBaseAssetId(
						ctx.project,
						ctx.workId,
						location.id,
					)
					const baseLocationRecord = ctx.project.store.getAsset(
						ctx.workId,
						baseLocationId,
					)
					const locPath =
						location.references?.[0]?.path ??
						baseLocationRecord?.filePath ??
						defaultAssetFilePath(ctx.volumeId, ctx.workId, baseLocationId)
					const bytes = await readOptionalProjectBytes(ctx.project, locPath)
					if (bytes) {
						assembledRefs.push({
							path: locPath,
							role: 'location',
							label: `${location.name} location reference`,
							bytes,
						})
					}
				}
			}

			// 画风等可选参考保持在前，基准、选定候选与参考附件等必选参考排在末尾。
			if (baseImage) assembledRefs.push(baseImage)
			if (sourceCandidate) {
				assembledRefs.push({
					role: 'identity',
					path: sourceCandidate.filePath,
					label: '选中的原候选',
					bytes: await ctx.project.readFile(sourceCandidate.filePath),
				})
			}
			for (const ref of designatedRefs) {
				assembledRefs.push({
					path: ref.filePath,
					role: 'identity',
					label: [
						ref.referenceKind === 'face'
							? '脸部参考'
							: ref.referenceKind === 'full_body'
								? '全身参考'
								: undefined,
						ref.filename,
						ref.note,
					]
						.filter(Boolean)
						.join('：'),
					bytes: await ctx.project.readFile(ref.filePath),
				})
			}
			const compiledPrompt = compileArtPrompt({
				kind: params.kind,
				description: params.description ?? params.subject,
				style: styleText,
				slots: {
					subject: params.subject,
					pose: params.pose,
					camera: params.camera,
					lighting: params.lighting,
					mood: params.mood,
					expressionCue: params.expressionCue,
				},
				references: assembledRefs,
				characters: character ? [character] : [],
				characterDescriptionFallback: character
					? buildAppearanceLock(character)
					: undefined,
				keep: params.keep,
				retryNote: params.retryNote,
			})

			const inputDir = `volumes/${ctx.volumeId}/works/${ctx.workId}/inputs`
			const baseRef = baseImage?.bytes
				? contentRefForBytes(baseImage.path, baseImage.bytes)
				: null
			if (baseRef && baseImage?.bytes) {
				baseRef.path = `${inputDir}/image-base/${baseRef.contentId}.webp`
				await savePaintInput(ctx, baseRef.path, baseImage.bytes, signal)
			}
			const styleSnapshotRef = await saveStyleSnapshot(
				ctx,
				styleEntry,
				assembledRefs,
				signal,
			)
			const targetRevision =
				frozen?.assetRevision ??
				ctx.project.store.getAsset(ctx.workId, params.assetId)?.revision ??
				0
			signal?.throwIfAborted()
			const unverifiedKey = unverifiedImageRequests(
				ctx.project,
				ctx.workId,
			).get(params.assetId)
			const styleDelivery =
				!attempt &&
				!retry &&
				params.kind === 'main-visual' &&
				params.assetId === 'main_visual' &&
				session?.origin === 'pipeline' &&
				session.anchorKind === 'style'
					? pendingStyleImageDeliveryKey(
							ctx.project,
							ctx.workId,
							targetRevision,
							ctx.sessionId,
						)
					: undefined
			if (styleDelivery?.ambiguous)
				return artError<ArtPaintDetails>(
					'主视觉有多份未交付的本地结果，无法确定应继续哪一份。',
					{
						assetId: params.assetId,
						checkPassed: false,
						requestUncertain: true,
						referenceCount: 0,
					},
				)
			const priorKey =
				attempt?.requestKey ?? retry?.requestKey ?? styleDelivery?.requestKey
			const priorDelivery = priorKey
				? imageDeliveryCheckpoint(
						ctx.project,
						ctx.workId,
						params.assetId,
						targetRevision,
						priorKey,
					)
				: undefined
			const resumeKey = priorDelivery?.available ? priorKey : undefined
			const checkpointPath = (requestKey: string) =>
				`${inputDir}/image-delivery/${createHash('sha256').update(requestKey).digest('hex')}`
			let resumeImage: { bytes: Buffer } | { url: string } | undefined
			if (resumeKey) {
				const path = checkpointPath(resumeKey)
				if (await ctx.project.exists(path + '.bytes'))
					resumeImage = { bytes: await ctx.project.readFile(path + '.bytes') }
				else if (await ctx.project.exists(path + '.url'))
					resumeImage = {
						url: (await ctx.project.readFile(path + '.url')).toString('utf8'),
					}
				else
					return artError<ArtPaintDetails>(
						'这次图片请求的本地成果已缺失，请核对后再处理。',
						{
							assetId: params.assetId,
							checkPassed: false,
							requestUncertain: true,
							referenceCount: 0,
						},
					)
			}
			if (unverifiedKey && unverifiedKey !== resumeKey) {
				return artError<ArtPaintDetails>('该图的上一请求尚未核实。', {
					assetId: params.assetId,
					checkPassed: false,
					requestUncertain: true,
					referenceCount: 0,
				})
			}

			const startRequest = (previous?: string) =>
				startModelRequest(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					targetId: params.assetId,
					resumeImageRequestKey: previous,
					inputRef: {
						assetId: params.assetId,
						assetRevision: targetRevision,
						chapterId: frozen?.chapterId ?? resolvedChapterId,
						inputChapterRevision: frozen?.inputChapterRevision,
						chapterSnapshotRef: frozen?.chapterSnapshotRef,
						...(resolvedBaseAssetId
							? { baseAssetId: resolvedBaseAssetId }
							: {}),
						...(baseRef ? { baseRef } : {}),
						...(styleRef ? { styleRef } : {}),
						styleSnapshotRef,
						upstreamResultRefs: [],
					},
				})
			const track = (key: string) =>
				trackImageRequest(ctx.project, ctx.workId, params.assetId, key, {
					baseAssetId: resolvedBaseAssetId ?? undefined,
					baseRef: baseRef ?? undefined,
					styleRef: styleRef ?? undefined,
					styleSnapshotRef,
					upstreamResultRefs: [],
				})
			let fresh = resumeKey
				? undefined
				: startRequest(attempt?.requestKey ?? retry?.requestKey)
			const request =
				fresh ??
				(resumeKey &&
					priorDelivery && {
						requestKey: resumeKey,
						deliver: priorDelivery.deliver,
						interrupt: priorDelivery.interrupt,
					})
			if (!request)
				throw new DomainProjectError(
					'conflict',
					'缺少该图片请求的本地交付记录。',
				)
			let activeRequest = request
			track(activeRequest.requestKey)
			let checkpointWritten = Boolean(resumeKey)
			try {
				signal?.throwIfAborted()
				let rendered: ArtImageRenderResult
				try {
					const imageInput: Omit<
						ArtImageRenderRequest,
						'onAccepted' | 'onRefusal' | 'onRefusedRetry'
					> = {
						requestKey: activeRequest.requestKey,
						checkpoint: async (image) => {
							const path = checkpointPath(activeRequest.requestKey)
							if ('bytes' in image)
								await savePaintInput(ctx, path + '.bytes', image.bytes, signal)
							else
								await savePaintInput(
									ctx,
									path + '.url',
									Buffer.from(image.url),
									signal,
								)
							imageDeliveryCheckpoint(
								ctx.project,
								ctx.workId,
								params.assetId,
								targetRevision,
								activeRequest.requestKey,
							)?.save()
							checkpointWritten = true
						},
						prompt: compiledPrompt,
						references: assembledRefs
							.filter(
								(
									ref,
								): ref is ArtPaintReference & {
									bytes: Buffer
								} => ref.bytes !== undefined,
							)
							.map((ref) => ({
								path: ref.path,
								role: ref.role,
								label: ref.label,
								bytes: ref.bytes,
							})),
						width: target.width,
						height: target.height,
						transparent,
						quality: params.quality,
						signal,
					}
					if (resumeImage) {
						if (!ctx.imageEngine.resumeImage)
							throw new DomainProjectError(
								'conflict',
								'当前绘图服务无法处理本地交付。',
							)
						rendered = await ctx.imageEngine.resumeImage({
							...imageInput,
							resumeImage,
						})
					} else {
						if (!fresh)
							throw new DomainProjectError('conflict', '缺少本次绘图请求。')
						let generating = fresh
						rendered = await ctx.imageEngine.renderImage({
							...imageInput,
							onAccepted: (providerRef) => generating.accept(providerRef),
							onRefusal: () => generating.reject(),
							onRefusedRetry: () => {
								const previous = generating.requestKey
								generating.reject()
								generating.interrupt('图片服务明确限流，未受理绘制。')
								generating = startRequest(previous)
								fresh = generating
								activeRequest = generating
								track(generating.requestKey)
								return generating.requestKey
							},
						})
					}
				} catch (error) {
					const rawMessage =
						error instanceof Error ? error.message : String(error)
					const knownPolicy = isContentPolicyMessage(rawMessage)
					if (
						knownPolicy ||
						(error instanceof AgentRuntimeError &&
							error.code !== 'network_error')
					)
						fresh?.reject()
					activeRequest.interrupt('图片请求未交付')
					if (knownPolicy) {
						return {
							content: [
								{
									type: 'text',
									text: `资产「${params.assetId}」触发内容安全策略拦截，需由美术总监提交降敏方案并经创作者确认后再调整，严禁静默修改画面内容。`,
								},
							],
							details: {
								assetId: params.assetId,
								checkPassed: false,
								desensitizationRequired: true,
								issue: '模型内容策略拦截，需要创作者确认降敏方案。',
								referenceCount: assembledRefs.length,
								errorMessage: `资产「${assetCardLabel(params.assetId, assetCardLabelNamesFromBible(bible))}」触发内容安全策略拦截，需提交降敏方案并经创作者确认后再调整。`,
							},
							isError: true,
						}
					}
					if (
						imageDeliveryCheckpoint(
							ctx.project,
							ctx.workId,
							params.assetId,
							targetRevision,
							activeRequest.requestKey,
						)?.available
					)
						return artError<ArtPaintDetails>(
							'已保留这次绘图结果，可继续下载或处理，不会重新生成。',
							{
								assetId: params.assetId,
								checkPassed: false,
								localDeliveryPending: true,
								referenceCount: assembledRefs.length,
							},
						)
					const requestUncertain =
						!(error instanceof AgentRuntimeError) ||
						error.code === 'network_error'
					if (requestUncertain) {
						return artError<ArtPaintDetails>(
							'图片请求结果尚未核实，请在确认后再处理。',
							{
								assetId: params.assetId,
								checkPassed: false,
								requestUncertain: true,
								referenceCount: assembledRefs.length,
							},
						)
					}
					const errMsg = translateArtError(
						error,
						'调用生图模型失败，请稍后重试或检查模型配置。',
					)
					return artError<ArtPaintDetails>(errMsg, {
						assetId: params.assetId,
						checkPassed: false,
						issue: errMsg,
						retryExhausted:
							error instanceof AgentRuntimeError &&
							error.code === 'rate_limited',
						referenceCount: assembledRefs.length,
					})
				}

				signal?.throwIfAborted()
				if (rendered.refusal) {
					activeRequest.deliver('refused')
					return {
						content: [
							{
								type: 'text',
								text: `资产「${params.assetId}」触发内容审核拒绝，需由美术总监提交降敏确认提案并经创作者同意后再重绘。`,
							},
						],
						details: {
							assetId: params.assetId,
							checkPassed: false,
							desensitizationRequired: true,
							issue: rendered.refusalReason
								? translateArtError(
										rendered.refusalReason,
										'触发内容审核拒绝，需要创作者确认降敏调整。',
									)
								: '触发内容审核拒绝，需要创作者确认降敏调整。',
							referenceCount: assembledRefs.length,
							errorMessage: `资产「${assetCardLabel(params.assetId, assetCardLabelNamesFromBible(bible))}」触发内容审核拒绝，需提交降敏确认提案并经创作者同意后再重绘。`,
						},
						isError: true,
					}
				}

				let workingBytes = rendered.bytes
				if (
					ctx.imageEngine.postprocessEnabled &&
					ctx.imageEngine.upscaleImage
				) {
					workingBytes = await ctx.imageEngine.upscaleImage({
						bytes: workingBytes,
						targetWidth: target.width,
						targetHeight: target.height,
						transparent,
						signal,
					})
				}

				signal?.throwIfAborted()
				const baseRefBytes = derived ? assembledRefs[0]?.bytes : undefined
				const checkResult = await runDeterministicImageChecks(
					workingBytes,
					target,
					{
						transparent,
						base: baseRefBytes,
						variant: params.kind === 'variant',
					},
				)

				if (!checkResult.ok || !checkResult.png) {
					if (resumeKey) activeRequest.interrupt('本地图片内容未通过技术校验。')
					else activeRequest.deliver('technical_check_failed')
					return {
						content: [
							{
								type: 'text',
								text: `资产「${params.assetId}」技术校验未通过：${checkResult.issue ?? '图像规范检查失败。'}`,
							},
						],
						details: {
							assetId: params.assetId,
							checkPassed: false,
							unsupported: checkResult.unsupported,
							issue: checkResult.issue,
							referenceCount: assembledRefs.length,
							errorMessage: `资产「${assetCardLabel(params.assetId, assetCardLabelNamesFromBible(bible))}」技术校验未通过：${checkResult.issue ?? '图像规范检查失败。'}`,
						},
						isError: true,
					}
				}

				signal?.throwIfAborted()
				const dbKind: AssetKind =
					params.kind === 'main-visual' ? 'style' : params.kind
				const registered = await registerPainterCandidate(ctx.project, {
					workId: ctx.workId,
					volumeId: ctx.volumeId,
					assetId: params.assetId,
					kind: dbKind,
					metadata: {
						...(resolvedCharacterId
							? { characterId: resolvedCharacterId }
							: {}),
						...(resolvedOutfitId ? { outfitId: resolvedOutfitId } : {}),
						...(resolvedLocationId ? { locationId: resolvedLocationId } : {}),
						...(resolvedChapterId ? { chapterId: resolvedChapterId } : {}),
					},
					imageData: checkResult.png,
					baseAssetId: resolvedBaseAssetId,
					sessionId: ctx.sessionId,
					promptSummary: sanitizeCardText(
						`${params.subject}；${params.pose}；${params.mood}`,
					),
					baseRef,
					styleRef,
					targetRevision,
					onRecord: (candidate) => activeRequest.deliver(candidate.candidateId),
					actor: ctx.role,
					signal,
				})

				if (checkpointWritten) {
					for (const suffix of ['.bytes', '.url']) {
						try {
							await ctx.project.removeFile(
								checkpointPath(activeRequest.requestKey) + suffix,
							)
						} catch (error) {
							console.warn('Could not remove settled image checkpoint', {
								suffix,
								code:
									error instanceof Error && 'code' in error
										? error.code
										: undefined,
							})
						}
					}
				}

				return {
					content: [
						{
							type: 'text',
							text: `已完成资产「${params.assetId}」绘制并通过技术校验，候选版本为 ${registered.candidate.candidateId}（${checkResult.width}×${checkResult.height}）。`,
						},
					],
					details: {
						assetId: params.assetId,
						versionId: registered.candidate.candidateId,
						width: checkResult.width,
						assetLabel: assetCardLabel(
							params.assetId,
							assetCardLabelNamesFromBible(bible),
						),
						height: checkResult.height,
						checkPassed: true,
						referenceCount: assembledRefs.length,
					},
				}
			} catch (error) {
				activeRequest.interrupt('图片交付被中断')
				if (signal?.aborted) throw error
				if (
					imageDeliveryCheckpoint(
						ctx.project,
						ctx.workId,
						params.assetId,
						targetRevision,
						activeRequest.requestKey,
					)?.available
				)
					return artError<ArtPaintDetails>(
						'已保留这次绘图结果，可继续处理，不会重新生成。',
						{
							assetId: params.assetId,
							checkPassed: false,
							localDeliveryPending: true,
							referenceCount: assembledRefs.length,
						},
					)
				return artError<ArtPaintDetails>('图片交付未完成，请先核对这次交付。', {
					assetId: params.assetId,
					checkPassed: false,
					requestUncertain: true,
					referenceCount: assembledRefs.length,
				})
			}
		},
		present(args, result, context): UiCard {
			if (context.status === 'error' || result?.isError) {
				const details = result?.details
				return {
					kind: 'asset_preview',
					status: details?.desensitizationRequired ? 'warning' : 'error',
					title: details?.desensitizationRequired
						? '需要降敏确认'
						: '资产绘制未通过',
					summary: sanitizeCardText(
						details?.errorMessage ?? '出图或技术校验未能完成。',
					),
					assetIds: [args.assetId],
					fields: [
						{ label: '资产', value: assetCardLabel(args.assetId) },
						...(details?.unsupported
							? [{ label: '模型能力', value: '当前模型不支持透明底通道' }]
							: []),
					],
					...(details?.desensitizationRequired
						? {
								actions: [
									{
										id: 'desensitize_confirm',
										label: '确认降敏调整',
										kind: 'danger',
										actionType: 'desensitize_confirm',
										payload: { assetId: args.assetId },
									},
								],
							}
						: {}),
				}
			}

			if (!result?.details) {
				return {
					kind: 'asset_preview',
					status: 'running',
					title: '正在绘制美术资产',
					summary: `正在组装参考图并绘制「${assetCardLabel(args.assetId)}」…`,
					assetIds: [args.assetId],
				}
			}

			const { details } = result
			return {
				kind: 'asset_preview',
				status: 'success',
				title: '候选图绘制完成',
				summary: `资产「${details.assetLabel ?? assetCardLabel(details.assetId)}」已通过技术校验并登记候选版本。`,
				assetIds: [details.assetId],
				fields: [
					{
						label: '资产',
						value: details.assetLabel ?? assetCardLabel(details.assetId),
					},
					{
						label: '画布尺寸',
						value:
							details.width && details.height
								? `${details.width} × ${details.height}`
								: '默认尺寸',
					},
					{ label: '技术校验', value: '通过（分辨率/安全区/边缘达标）' },
					{
						label: '候选版本',
						value: assetCandidateDisplayLabel(
							ctx.project,
							ctx.workId,
							details.assetId,
							details.versionId,
						),
					},
				],
			}
		},
	})
	const pool = ctx.manualImagePool
	if (!pool) return artPaint
	return {
		...artPaint,
		executionMode: 'parallel' as const,
		execute(id: string, params: ArtPaintArgs, signal?: AbortSignal) {
			const { project, workId } = ctx
			const { assetId } = params
			return pool.runManual(
				project,
				workId,
				assetId,
				manualPaintBase(ctx, params),
				() => artPaint.execute(id, params, signal),
				signal,
			)
		},
	}
}
