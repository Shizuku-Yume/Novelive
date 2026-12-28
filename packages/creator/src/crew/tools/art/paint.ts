import {
	AgentRuntimeError,
	type CrewTool,
	defineCrewTool,
	imageFailureInfo,
	sanitizeCardText,
	sanitizeUserFacingError,
} from '../../../agent-runtime'
import type { ContentRef } from '../../../contract/refs'
import {
	contentRefForBytes,
	currentAttempt,
	type FrozenInput,
	getAssetCandidate,
	getAttempt,
	listAssetCandidates,
	listAssetReferences,
	prepareLocalEdit,
	primaryStyle,
	recordAttemptCandidate,
	registerPainterCandidate,
	rejectAssetCandidate,
	resolveWorkImageStyle,
	trackImageRequest,
	workAssetLabel,
	workVisualIdea,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import {
	approvedPaint,
	imageDeliveryCheckpoint,
	pendingSessionImage,
	readModelRequest,
	startModelRequest,
	unverifiedImageRequests,
} from '../../../domain/execution'
import { addWaitingCandidate } from '../../../domain/gates'
import { readOriginal } from '../../../domain/illustrations'
import { type AssetKind, DomainProjectError } from '../../../domain/project'
import { isStorageError } from '../../../fs-error'
import { prepareLlmImage } from '../../../models'
import { roleDisplayName } from '../crew-sync'
import { continuityText } from './continuity'
import { assetPrefixOf, validatePaintAssetId } from './directives'
import { artError } from './errors'
import {
	depictedCharacters,
	designReference,
	locationReference,
	withDrawnGuests,
	wornLooks,
	wornOutfit,
} from './figures'
import {
	askedBase,
	defaultAssetFilePath,
	manualPaintBase,
	readOptionalProjectBytes,
	resolveLocationBaseAssetId,
	workScope,
} from './helpers'
import { paintPresenter } from './paint-card'
import { paintDelivery, savePaintInput } from './paint-delivery'
import {
	readFrozenBytes,
	type StyleSnapshot,
	saveStyleSnapshot,
	selectStyleRefsForKind,
} from './paint-references'
import { type ArtPaintArgs, artPaintSchema } from './paint-schema'
import {
	buildAppearanceLock,
	buildPortraitNote,
	compileArtPrompt,
	stripNegativePhrasingDetailed,
} from './prompt'
import { attachedReferences, originalReferences } from './shown-references'
import { preparePaintCandidates } from './technical-check'
import type {
	ArtImageRenderRequest,
	ArtImageRenderResult,
	ArtPaintDetails,
	ArtPaintReference,
	ArtToolsContext,
	PlannedAssetInputItem,
} from './types'
import { usageNote } from './usage-note'

const DEFAULT_PORTRAIT_DIMENSIONS = { width: 1024, height: 1536 } as const
const DEFAULT_LANDSCAPE_DIMENSIONS = { width: 1920, height: 1080 } as const

export function createArtPaintTool(ctx: ArtToolsContext) {
	let vision = false
	function normalize<T extends { assetId: string; kind: string }>(params: T) {
		if (ctx.paintAssetId) {
			// 已登记的另一张图不是当前任务的简写，保留原编号交给执行入口拒绝。
			if (
				params.assetId === ctx.paintAssetId ||
				ctx.project.store.getAsset(ctx.workId, params.assetId)
			)
				return params
			return {
				...params,
				assetId: ctx.paintAssetId,
				characterId: undefined,
				outfitId: undefined,
				locationId: undefined,
			}
		}
		if (params.kind === 'main-visual')
			return {
				...params,
				assetId:
					primaryStyle(ctx.project, ctx.workId)?.assetId ?? 'main_visual',
			}
		const plain = `${params.assetId}/neutral`
		if (
			params.assetId.split('/').length === 2 &&
			(params.kind === 'character' || params.kind === 'expression') &&
			!ctx.project.store.getAsset(ctx.workId, params.assetId) &&
			ctx.project.store.getAsset(ctx.workId, plain)
		)
			return { ...params, assetId: plain }
		return params
	}
	function prepareArguments(args: unknown) {
		if (
			!args ||
			typeof args !== 'object' ||
			Array.isArray(args) ||
			!('assetId' in args) ||
			typeof args.assetId !== 'string' ||
			!('kind' in args) ||
			typeof args.kind !== 'string'
		)
			return args
		return normalize({ ...args, assetId: args.assetId, kind: args.kind })
	}
	const label = '绘制美术候选图'
	const artPaint = defineCrewTool<typeof artPaintSchema, ArtPaintDetails>({
		name: 'art_paint',
		label,
		description:
			'画一张候选图，不覆盖正在使用的图。工具自动完成参考图组装、设定色锁拼装、调用生图引擎、技术合规校验并写入候选版本。',
		parameters: artPaintSchema,
		executionMode: ctx.manualImagePool ? 'parallel' : 'sequential',
		replay: 'never',
		onModelInput(supportsImages) {
			vision = supportsImages
		},
		async execute(_toolCallId, params: ArtPaintArgs, signal) {
			const turn = ctx.imageTurnSignal?.()
			if (ctx.role !== 'painter' && ctx.role !== 'producer') {
				return artError<ArtPaintDetails>(
					`权限不足：出图仅限画师和制片执行，当前角色为「${roleDisplayName(ctx.role)}」。`,
					{
						assetId: params.assetId,
						checkPassed: false,
						referenceCount: 0,
					},
				)
			}

			params = normalize(params)
			const { assetId } = params
			if (ctx.paintAssetId && assetId !== ctx.paintAssetId)
				return artError<ArtPaintDetails>(
					`本次只绘制「${ctx.paintAssetId}」，不要提交其他画面的绘制要求。`,
					{ assetId, checkPassed: false, referenceCount: 0 },
				)
			const pool = ctx.manualImagePool
			const waiting =
				turn && signal ? AbortSignal.any([turn, signal]) : (turn ?? signal)
			try {
				return await (pool
					? pool.runManual(
							ctx.project,
							ctx.workId,
							assetId,
							manualPaintBase(ctx, params),
							draw,
							waiting,
						)
					: draw())
			} catch (error) {
				if (
					!turn?.aborted ||
					signal?.aborted ||
					(error !== turn.reason &&
						!(error instanceof AgentRuntimeError && error.code === 'aborted'))
				)
					throw error
				return artError<ArtPaintDetails>(
					'创作者刚刚补充了要求，这张尚未发送，请按新要求判断。',
					{ assetId, checkPassed: false, referenceCount: 0 },
				)
			}
			async function draw(): ReturnType<
				CrewTool<typeof artPaintSchema, ArtPaintDetails>['execute']
			> {
				turn?.throwIfAborted()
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
				const strippedSlots = slotInputs.map(stripNegativePhrasingDetailed)
				const removedNegatives = strippedSlots.flatMap((slot) => slot.removed)
				if (
					strippedSlots[0].text.length === 0 ||
					strippedSlots[1].text.length === 0 ||
					strippedSlots[4].text.length === 0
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
				params = {
					...params,
					subject: strippedSlots[0].text,
					pose: strippedSlots[1].text,
					camera: strippedSlots[2].text || undefined,
					lighting: strippedSlots[3].text || undefined,
					mood: strippedSlots[4].text,
					expressionCue: strippedSlots[5].text || undefined,
				}
				const existingAsset = ctx.project.store.getAsset(
					ctx.workId,
					params.assetId,
				)
				// 编号本身已说明画的是什么，类型填错时按编号来。
				const [, second, third] = params.assetId.split('/')
				if (
					third &&
					params.kind !== 'character' &&
					params.kind !== 'expression'
				)
					params = {
						...params,
						kind: third === 'neutral' ? 'character' : 'expression',
					}
				else if (second && !third && params.kind === 'cg')
					params = { ...params, kind: 'location' }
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
				const local = attempt
					? undefined
					: pendingSessionImage(
							ctx.project,
							ctx.workId,
							ctx.sessionId,
							params.assetId,
							existingAsset?.revision ?? 0,
						)
				if (local?.ambiguous)
					return artError<ArtPaintDetails>(
						'这张图有多份未交付的本地结果，无法确定应继续哪一份。',
						{
							assetId: params.assetId,
							checkPassed: false,
							localDeliveryPending: true,
							referenceCount: 0,
						},
					)
				const retry = attempt
					? undefined
					: (local ??
						approvedPaint(
							ctx.project,
							ctx.workId,
							ctx.sessionId,
							params.assetId,
						))
				const frozen: Partial<FrozenInput> | undefined =
					attempt?.input ?? retry?.input
				// 派生图的类型和基准由计划与本次冻结输入决定，不能随工具参数漂移。
				let resolvedBaseAssetId =
					frozen?.baseAssetId ??
					existingAsset?.baseAssetId ??
					askedBase(ctx, params)
				if (resolvedBaseAssetId === params.assetId)
					resolvedBaseAssetId = undefined
				if (
					existingAsset?.kind === 'variant' ||
					existingAsset?.kind === 'expression'
				) {
					if (params.kind !== existingAsset.kind)
						params = { ...params, kind: existingAsset.kind }
				} else if (
					existingAsset?.kind === 'location' &&
					params.kind === 'variant' &&
					(ctx.paintAssetId || !resolvedBaseAssetId)
				) {
					// 计划里它自己就是基准；当成变体去等另一张，两张会互相空等。
					params = { ...params, kind: 'location' }
					resolvedBaseAssetId = undefined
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
					resolvedCharacterId =
						params.characterId ??
						(typeof existingAsset?.metadata.characterId === 'string'
							? existingAsset.metadata.characterId
							: undefined) ??
						firstSeg
					// 画的是哪一套以图的编号为准。
					resolvedOutfitId = secondSeg ?? params.outfitId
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
					// 章节编号乱填时按这张图登记的章节算。
					resolvedChapterId =
						(params.chapterId &&
						ctx.project.store.getChapter(ctx.workId, params.chapterId)
							? params.chapterId
							: undefined) ??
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

				const scope = workScope(ctx)
				const bible = await resolveInheritedBible(ctx.project, scope)
				const snapshot: StyleSnapshot | undefined = frozen?.styleSnapshotRef
					? JSON.parse(
							(await readFrozenBytes(ctx, frozen.styleSnapshotRef)).toString(
								'utf8',
							),
						)
					: undefined
				// 旧作品导入时只记下库 ID。用户明确重试主视觉时，补齐原来漏掉的样本。
				const missingSelection =
					retry &&
					params.kind === 'main-visual' &&
					snapshot &&
					!snapshot.references.length &&
					!snapshot.style?.source &&
					workVisualIdea(ctx.project, ctx.workId)?.styleId
				const useSnapshot = snapshot && !missingSelection
				const styleEntry = useSnapshot
					? (snapshot.style ?? undefined)
					: await resolveWorkImageStyle(
							ctx.project,
							scope,
							snapshot?.style ?? bible.style[0],
						)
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

				const derived =
					params.kind === 'expression' || params.kind === 'variant'
				const poseVariant =
					params.kind === 'expression' && existingAsset?.metadata.pose === true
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
				// 事件图和主视觉给每个出场角色带一张自己的定稿或原画。
				const everyone =
					params.kind === 'cg' || params.kind === 'main-visual'
						? depictedCharacters(
								withDrawnGuests(ctx.project, ctx.workId, bible.character),
								existingAsset?.depicts?.characters,
								[params.subject, params.pose, params.description].join('\n'),
							)
						: []
				const depicted = everyone.length
					? everyone
					: character
						? [character]
						: []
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
						!(await ctx.project.exists(sourceCandidate.filePath)))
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
				const droppedReferences: { path: string; label: string }[] = []
				const attached = params.originals?.length
					? await originalReferences(ctx, params)
					: params.attachedAs && !derived
						? await attachedReferences(ctx, params.attachedAs)
						: []
				if (derived && attached.length)
					return artError<ArtPaintDetails>(
						'表情和变体照正在用的那张画，不能直接照原书插图画。先照插图重画立绘或场景本身，采用后再画它们。',
						{ assetId: params.assetId, checkPassed: false, referenceCount: 0 },
					)
				// 只改一处：现在这张图就是底图，画风和人物都已经在图里。
				const candidates = listAssetCandidates(
					ctx.project,
					ctx.workId,
					params.assetId,
				)
				const localEdit = existingAsset?.metadata
					.localEdit as PlannedAssetInputItem['localEdit']
				const currentPath =
					params.change && params.kind !== 'expression'
						? (candidates.find((c) => c.candidateId === params.candidateId)
								?.filePath ??
							existingAsset?.currentContent?.path ??
							candidates.at(-1)?.filePath)
						: undefined
				const editSource =
					currentPath &&
					(await readOptionalProjectBytes(ctx.project, currentPath))
				// 局部修订只借用候选的选区，框外和版本回执始终取自导演看过的正式背景。
				const currentBytes = localEdit ? undefined : editSource
				const requiredCount =
					(currentBytes || derived || resolvedBaseAssetId ? 1 : 0) +
					(sourceCandidate ? 1 : 0) +
					designatedRefs.length +
					attached.length
				if (requiredCount > limit)
					throw new DomainProjectError(
						'invalid_document',
						`本次绘制需要 ${requiredCount} 张必选参考图，超出当前模型 ${limit} 张参考上限，请减少指定的候选或参考附件。`,
					)
				const styleWanted = Math.min(ctx.maxStyleReferences ?? 3, 3)
				const styleLimit = Math.min(
					styleWanted,
					Math.max(0, limit - requiredCount),
				)

				const addFigures = async () => {
					for (const figure of depicted) {
						const ref = await designReference(ctx.project, ctx.workId, figure, {
							// 填的造型只属于 characterId 那个人。
							outfitId:
								(depicted.length === 1 || figure.id === params.characterId
									? params.outfitId
									: undefined) ??
								wornOutfit(existingAsset?.metadata, figure.id),
							redesign: params.kind === 'character',
						})
						if (!ref) continue
						if (assembledRefs.length + requiredCount < limit)
							assembledRefs.push(ref)
						else droppedReferences.push({ path: ref.path, label: ref.label })
					}
				}
				// 换装也要冻结实际送绘的身份参考，不能等候选返回后再读取当前版本。
				let baseImage: ArtPaintReference | undefined

				if (currentPath && currentBytes) {
					baseImage = {
						path: currentPath,
						role: 'base',
						label: 'picture to edit',
						bytes: currentBytes,
					}
					if (params.kind === 'cg') await addFigures()
				} else if (derived || resolvedBaseAssetId) {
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
								errorMessage: `未找到基准图「${workAssetLabel(ctx.project, ctx.workId, baseAssetId)}」的图像文件，请先完成基准图绘制。`,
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
				if (!derived && !currentBytes) {
					if (useSnapshot) {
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
						for (const { source } of selected.slice(styleLimit, styleWanted)) {
							droppedReferences.push({
								path: source,
								label:
									styleEntry?.references?.find((ref) => ref.path === source)
										?.description ?? source,
							})
						}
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
							styleWanted,
						)
						for (const ref of styleRefs.slice(styleLimit))
							droppedReferences.push({ path: ref.path, label: ref.label })
						for (const ref of styleRefs.slice(0, styleLimit)) {
							const bytes =
								styleEntry?.source?.kind === 'illustration'
									? await readOriginal(ctx.project, ref.path)
									: await readOptionalProjectBytes(ctx.project, ref.path)
							if (bytes) assembledRefs.push({ ...ref, bytes })
							else if (styleEntry?.source?.kind === 'library')
								return artError<ArtPaintDetails>(
									'作品的画风样本缺失，请在作品设置中重新选择画风。',
									{
										assetId: params.assetId,
										checkPassed: false,
										referenceCount: 0,
										retryExhausted: true,
									},
								)
						}
					}
					await addFigures()
					if (params.kind === 'cg' && location) {
						const ref = await locationReference(ctx, location)
						if (assembledRefs.length + requiredCount >= limit)
							droppedReferences.push({ path: ref.path, label: ref.label })
						else if (ref.bytes) assembledRefs.push({ ...ref, bytes: ref.bytes })
					}
				}

				// 画风等可选参考保持在前，基准、选定候选与参考附件等必选参考排在末尾。
				// 图片接口把第一张当作要改的图。
				if (currentBytes && baseImage) assembledRefs.unshift(baseImage)
				else if (baseImage) assembledRefs.push(baseImage)
				if (sourceCandidate) {
					assembledRefs.push({
						role: 'identity',
						path: sourceCandidate.filePath,
						label: '选中的原候选',
						bytes: await ctx.project.readFile(sourceCandidate.filePath),
					})
				}
				if (params.attachedAs === 'style') assembledRefs.unshift(...attached)
				else assembledRefs.push(...attached)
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
				// 重试可能沿用旧快照，改图也可能选了另一张候选。只标注与现用图一致的内容。
				const annotated =
					transparent &&
					character?.costumeFacings?.length &&
					(baseImage || !sourceCandidate)
						? character
						: undefined
				const imageRef =
					baseImage?.bytes && (!currentBytes || annotated)
						? contentRefForBytes(baseImage.path, baseImage.bytes)
						: null
				if (
					localEdit &&
					(!baseImage?.bytes ||
						!imageRef ||
						!resolvedBaseAssetId ||
						localEdit.contentId !== imageRef.contentId)
				) {
					const errorMessage =
						'局部变化的基准背景已更换，请重新看图并框定范围。'
					return artError<ArtPaintDetails>(errorMessage, {
						assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage,
					})
				}
				const localPatch =
					localEdit && baseImage?.bytes
						? await prepareLocalEdit(baseImage.bytes, localEdit)
						: undefined
				const renderSize = localPatch
					? { width: localPatch.area.width, height: localPatch.area.height }
					: target
				const portraitNote = annotated
					? buildPortraitNote(
							annotated,
							!currentBytes && resolvedBaseAssetId
								? ctx.project.store.getAsset(ctx.workId, resolvedBaseAssetId)
								: existingAsset,
							imageRef?.contentId,
						)
					: undefined
				const compiledPrompt = compileArtPrompt({
					kind: params.kind,
					poseVariant,
					continuity:
						existingAsset?.status === 'drawn' && !ctx.paintAssetId
							? undefined
							: continuityText(
									existingAsset?.metadata,
									params.assetId,
									depicted,
									frozen?.chapterId ?? resolvedChapterId,
									true,
								),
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
					characters: depicted,
					portraitNote,
					worn:
						params.kind === 'cg'
							? wornLooks(existingAsset?.metadata, depicted)
							: [],
					characterDescriptionFallback: character
						? buildAppearanceLock(character)
						: undefined,
					outfit: character?.costumes?.find((c) => c.id === resolvedOutfitId)
						?.description,
					keep: params.keep,
					retryNote: params.retryNote,
					change: localEdit
						? [localEdit.change, params.change].filter(Boolean).join('；')
						: currentBytes
							? params.change
							: undefined,
				})

				const inputDir = `volumes/${ctx.volumeId}/works/${ctx.workId}/inputs`
				// 在旧图上改一处时，它照的仍是旧图当初照的那张基准；早先的候选漏记过，按现在的算。
				const drawnFrom = [
					...candidates.filter((c) => c.filePath === currentPath),
					{
						baseAssetId: existingAsset?.baseAssetId,
						baseRef: existingAsset?.metadata.baseRef as ContentRef | undefined,
					},
				].find((c) => c.baseRef && c.baseAssetId === resolvedBaseAssetId)
				const baseRef = currentBytes
					? ((resolvedBaseAssetId
							? (drawnFrom?.baseRef ??
								ctx.project.store.getAsset(ctx.workId, resolvedBaseAssetId)
									?.currentContent)
							: undefined) ?? null)
					: imageRef
				if (!currentBytes && baseRef && baseImage?.bytes) {
					baseRef.path = `${inputDir}/image-base/${baseRef.contentId}.webp`
					await savePaintInput(ctx, baseRef.path, baseImage.bytes, signal)
				}
				if (localPatch) {
					for (const ref of assembledRefs) {
						if (!ref.bytes) continue
						if (ref === baseImage)
							ref.bytes = await localPatch.crop(editSource || ref.bytes)
						else if (ref.path === sourceCandidate?.filePath)
							ref.bytes = await localPatch.crop(ref.bytes)
					}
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
				const priorKey = attempt?.requestKey ?? retry?.requestKey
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
				const delivery = await paintDelivery(
					ctx,
					inputDir,
					params.assetId,
					targetRevision,
					resumeKey,
				)
				signal?.throwIfAborted()
				if (!resumeKey) turn?.throwIfAborted()
				if (resumeKey) {
					if (!delivery.resumeFiles.size)
						return artError<ArtPaintDetails>(
							'这张图下载好的文件不见了，请重新画。',
							{
								assetId: params.assetId,
								checkPassed: false,
								requestUncertain: true,
								referenceCount: 0,
							},
						)
				}
				if (
					unverifiedKey &&
					unverifiedKey !== resumeKey &&
					unverifiedKey !== retry?.requestKey
				) {
					return artError<ArtPaintDetails>(
						'这张图还没收到结果，可能已计费。请在制作队列核对后单独重试。',
						{
							assetId: params.assetId,
							checkPassed: false,
							requestUncertain: true,
							referenceCount: 0,
						},
					)
				}

				const patchBase =
					localEdit && resolvedBaseAssetId
						? {
								baseAssetId: resolvedBaseAssetId,
								contentId: localEdit.contentId,
							}
						: undefined
				if (
					!resumeKey &&
					patchBase &&
					ctx.project.store.getAsset(ctx.workId, patchBase.baseAssetId)
						?.currentContent?.contentId !== patchBase.contentId
				) {
					const errorMessage =
						'局部变化的基准背景已更换，请重新看图并框定范围。'
					return artError<ArtPaintDetails>(errorMessage, {
						assetId,
						checkPassed: false,
						referenceCount: 0,
						errorMessage,
					})
				}
				const assistant = !resumeKey
					? ctx.project.database
							.prepare(
								`SELECT entry_id FROM session_entry WHERE session_id=? AND actor='assistant' AND kind='message' ORDER BY seq DESC LIMIT 1`,
							)
							.get(ctx.sessionId)
					: undefined
				const startRequest = (previous?: string) =>
					startModelRequest(ctx.project, {
						workId: ctx.workId,
						sessionId: ctx.sessionId,
						targetId: params.assetId,
						resumeImageRequestKey: previous,
						inputRef: {
							...(assistant
								? {
										toolCallId: _toolCallId,
										assistantEntryId: String(assistant.entry_id),
									}
								: {}),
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
				try {
					signal?.throwIfAborted()
					let rendered: ArtImageRenderResult
					try {
						const imageInput = {
							localEdit: patchBase,
							requestKey: activeRequest.requestKey,
							checkpoint: (image, index = 0) =>
								delivery.save(activeRequest.requestKey, image, index),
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
							width: renderSize.width,
							height: renderSize.height,
							transparent,
							quality: params.quality,
							signal,
						} satisfies Omit<
							ArtImageRenderRequest,
							'onAccepted' | 'onRefusal' | 'onRefusedRetry' | 'dispatchSignal'
						>
						if (resumeKey) {
							if (!ctx.imageEngine.resumeImage)
								throw new DomainProjectError(
									'conflict',
									'当前绘图服务无法处理本地交付。',
								)
							const results: Buffer[] = []
							let failure: unknown
							for (const [index, path] of [...delivery.resumeFiles].sort(
								([a], [b]) => a - b,
							)) {
								signal?.throwIfAborted()
								const bytes = await ctx.project.readFile(path)
								try {
									const result = await ctx.imageEngine.resumeImage({
										...imageInput,
										checkpoint: (image) => imageInput.checkpoint(image, index),
										resumeImage: path.endsWith('.bytes')
											? { bytes }
											: { url: bytes.toString('utf8') },
									})
									results.push(result.bytes)
								} catch (error) {
									if (signal?.aborted || isStorageError(error)) throw error
									failure = error
								}
							}
							if (!results.length) throw failure
							rendered = {
								bytes: results[0],
								additionalImages: results.slice(1),
							}
						} else {
							if (!fresh)
								throw new DomainProjectError('conflict', '缺少本次绘图请求。')
							let generating = fresh
							const restart = (message: string) => {
								turn?.throwIfAborted()
								generating = ctx.project.store.runInTransaction(() => {
									generating.interrupt(message)
									const next = startRequest(generating.requestKey)
									track(next.requestKey)
									return next
								})
								fresh = generating
								activeRequest = generating
								return generating.requestKey
							}
							rendered = await ctx.imageEngine.renderImage({
								...imageInput,
								onAccepted: (providerRef) => generating.accept(providerRef),
								onRefusal: () => generating.reject(),
								onRefusedRetry: restart,
								dispatchSignal: turn,
							})
						}
					} catch (error) {
						if (signal?.aborted) {
							activeRequest.interrupt('绘图已停止。')
							throw error
						}
						if (turn?.aborted && error === turn.reason) {
							activeRequest.interrupt('创作者补充了要求，未发送绘图请求。')
							throw error
						}
						const imageFailure =
							error instanceof AgentRuntimeError
								? imageFailureInfo(error.structured)
								: undefined
						const diagnostic =
							error instanceof AgentRuntimeError
								? sanitizeUserFacingError(
										error.structured.message.split('原话：', 1)[0],
										'图片请求未交付。',
									)
								: undefined
						activeRequest.interrupt(
							diagnostic ? `绘图：${diagnostic}` : '图片请求未交付。',
						)
						if (
							imageDeliveryCheckpoint(
								ctx.project,
								ctx.workId,
								params.assetId,
								targetRevision,
								activeRequest.requestKey,
							)?.available
						) {
							const message =
								(diagnostic ?? '') +
								'已保留这次绘图结果，可继续下载或处理，不会重新生成。'
							return artError<ArtPaintDetails>(message, {
								assetId: params.assetId,
								checkPassed: false,
								localDeliveryPending: true,
								errorMessage: message,
								imageFailure,
								referenceCount: assembledRefs.length,
							})
						}
						if (
							readModelRequest(ctx.project, activeRequest.requestKey)?.state ===
							'unknown'
						) {
							return artError<ArtPaintDetails>(
								diagnostic ??
									'还没收到图片，可能已计费。请到制作队列核对，重新画可能再次收费。',
								{
									assetId: params.assetId,
									checkPassed: false,
									requestUncertain: true,
									errorMessage: diagnostic,
									imageFailure,
									referenceCount: assembledRefs.length,
								},
							)
						}
						const errMsg = diagnostic ?? '调用生图模型失败。'
						const pause =
							error instanceof AgentRuntimeError
								? error.structured.details
								: undefined
						return artError<ArtPaintDetails>(errMsg, {
							assetId: params.assetId,
							checkPassed: false,
							issue: errMsg,
							imageFailure,
							...(pause?.imagePause === 'quota' ||
							pause?.imagePause === 'rate_limit'
								? {
										imagePause: pause.imagePause,
										...(typeof pause.retryAt === 'number'
											? { retryAt: pause.retryAt }
											: {}),
									}
								: {}),
							errorMessage: diagnostic,
							invalidImage:
								error instanceof AgentRuntimeError &&
								error.code === 'invalid_output',
							retryExhausted:
								!(error instanceof AgentRuntimeError) ||
								!error.structured.retryable ||
								error.code === 'rate_limited',
							referenceCount: assembledRefs.length,
						})
					}

					signal?.throwIfAborted()
					if (rendered.refusal) {
						activeRequest.deliver('refused')
						const cause = sanitizeUserFacingError(
							rendered.refusalReason,
							'图片触发内容审核拒绝。',
						)
						return artError<ArtPaintDetails>(
							`${cause}可以换含蓄的画法（背影、剪影、远景、光影，或事发前后的安静画面）再画一次，并告诉创作者改了什么。`,
							{
								assetId: params.assetId,
								checkPassed: false,
								desensitizationRequired: true,
								issue: cause,
								imageFailure: rendered.refusalInfo,
								referenceCount: assembledRefs.length,
								errorMessage: `${cause}换个含蓄的画法可以再试。`,
							},
						)
					}

					const { prepared, checkResult } = await preparePaintCandidates(
						ctx.imageEngine,
						rendered,
						renderSize,
						{
							transparent,
							base:
								derived && !localPatch ? assembledRefs[0]?.bytes : undefined,
							poseVariant,
							cutAtKnees:
								(params.kind === 'character' || poseVariant) &&
								(character?.stature ?? 1) >= 0.5,
						},
						signal,
					)
					const candidateIds: string[] = []
					const droppedRefLabels = droppedReferences.map((ref) => ref.label)

					const dbKind: AssetKind =
						params.kind === 'main-visual' ? 'style' : params.kind
					let rejected: string | undefined
					let previewPath: string | undefined
					if (prepared.length) {
						const registered = await registerPainterCandidate(ctx.project, {
							localPatch,
							workId: ctx.workId,
							volumeId: ctx.volumeId,
							assetId: params.assetId,
							kind: dbKind,
							metadata: {
								...(params.name?.trim() ? { name: params.name.trim() } : {}),
								...(resolvedCharacterId
									? { characterId: resolvedCharacterId }
									: {}),
								...(resolvedOutfitId ? { outfitId: resolvedOutfitId } : {}),
								...(resolvedLocationId
									? { locationId: resolvedLocationId }
									: {}),
								...(resolvedChapterId ? { chapterId: resolvedChapterId } : {}),
							},
							imageData: prepared[0].imageData,
							additionalImages: prepared
								.slice(1)
								.map((image) => image.imageData),
							baseAssetId: resolvedBaseAssetId,
							sessionId: ctx.sessionId,
							promptSummary: sanitizeCardText(
								`${params.subject}；${params.pose}；${params.mood}`,
							),
							baseRef,
							styleRef,
							targetRevision,
							onRecord: (candidate, siblings) => {
								for (const [index, image] of [
									candidate,
									...siblings,
								].entries()) {
									const issue = prepared[index].issue
									if (issue) {
										rejected ??= image.candidateId
										rejectAssetCandidate(ctx.project, image.candidateId, issue)
									} else {
										candidateIds.push(image.candidateId)
										addWaitingCandidate(ctx.project, image)
									}
								}
								activeRequest.deliver(candidate.candidateId)
								if (attempt && candidateIds.length)
									recordAttemptCandidate(
										ctx.project,
										ctx.workId,
										attempt.attemptId,
										activeRequest.requestKey,
										candidateIds[0],
										candidate.groupId,
									)
							},
							actor: ctx.role,
							signal,
						})
						if (localPatch) previewPath = registered.candidate.filePath
						await delivery.clear()
					}

					if (!checkResult.ok) {
						if (!rejected && resumeKey) {
							activeRequest.interrupt('本地图片内容未通过技术校验。')
						} else if (!rejected) {
							activeRequest.deliver('technical_check_failed')
						}
						return {
							content: [
								{
									type: 'text',
									text: `资产「${params.assetId}」技术校验未通过：${checkResult.issue}${rejected ? `已保留为候选 ${rejected}（标记为技术检查未过），创作者仍可采用。` : ''}`,
								},
							],
							details: {
								assetId: params.assetId,
								checkPassed: false,
								unsupported: checkResult.unsupported,
								issue: checkResult.issue,
								referenceCount: assembledRefs.length,
								...(rejected ? { versionId: rejected } : {}),
								errorMessage: `资产「${workAssetLabel(ctx.project, ctx.workId, params.assetId)}」技术校验未通过：${checkResult.issue}`,
							},
							isError: true,
						}
					}

					const candidateId = candidateIds[0]
					const { width, height } = localPatch ?? checkResult
					const { usedIn, unused } = usageNote(ctx, params.assetId)

					// 只在创作者的对话里带图：流程里的图另有监修验收。垫中灰底，抠坏的地方才看得出来。
					const seen =
						vision && ctx.adoptCandidate
							? await prepareLlmImage(
									previewPath
										? await ctx.project.readFile(previewPath)
										: checkResult.png,
									{
										maxEdge: 768,
										flattenAlpha: true,
										background: '#8c9098',
									},
								)
							: undefined

					return {
						content: [
							{
								type: 'text',
								text:
									`已完成资产「${params.assetId}」绘制并通过技术校验，候选版本为 ${candidateId}（${width}×${height}）。${ctx.adoptCandidate ? '图已直接显示在本对话里，创作者可以当场采用或放弃。他明说过画好直接换上，才用 assets_adopt 替他换；说先看看就等他表态。要照这张接着画表情，得先采用它。' : '接下来由美术监修看图验收，要改会带着意见回来。'}` +
									(candidateIds.length > 1
										? `同次绘制另有候选：${candidateIds.slice(1).join('、')}。`
										: '') +
									(assembledRefs.length
										? `\n带上的参考图：${assembledRefs.map((r) => r.label).join('、')}。`
										: '') +
									(ctx.adoptCandidate && params.attachedAs && !attached.length
										? `\n${derived ? '表情和变体照正在用的那张画，没有用附图。要照附图改样子，先重画立绘或场景本身。' : '这个对话里没有附图，这张是按文字和自动带的参考图画的。'}`
										: '') +
									(usedIn.length
										? `\n采用后这些章节里的同一张图会一起换：${usedIn.join('、')}。创作者只想改其中一场时，另起变体编号重画。`
										: unused && ctx.adoptCandidate
											? `\n${unused}`
											: '') +
									(removedNegatives.length
										? `\n已剔除负面表述：${removedNegatives.join('；')}。`
										: '') +
									(droppedRefLabels.length
										? `\n超出参考图上限，已省略：${droppedRefLabels.join('、')}。`
										: '') +
									(seen
										? '\n附图就是成品（灰底是为了看清抠图垫的，实际透明；立绘按规格只画到膝上）。对照创作者这次的要求看一眼：明显不符就按原要求再画一次，还不行就如实说哪里没做到；没看到的不要说做到了。'
										: ''),
							},
							...(seen
								? [
										{
											type: 'image' as const,
											mimeType: seen.mimeType,
											data: seen.bytes.toString('base64'),
										},
									]
								: []),
						],
						details: {
							assetId: params.assetId,
							versionId: candidateId,
							candidateIds,
							width,
							assetLabel: workAssetLabel(
								ctx.project,
								ctx.workId,
								params.assetId,
							),
							height,
							checkPassed: true,
							usedIn,
							referenceCount: assembledRefs.length,
							...(droppedRefLabels.length
								? { droppedReferences: droppedRefLabels }
								: {}),
						},
					}
				} catch (error) {
					const cause = signal?.aborted
						? '图片交付被中断'
						: sanitizeUserFacingError(error, '图片已画好，保存时出错。')
					activeRequest.interrupt(cause)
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
							`${cause}已保留这次绘图结果，可继续处理，不会重新生成。`,
							{
								assetId: params.assetId,
								checkPassed: false,
								localDeliveryPending: true,
								referenceCount: assembledRefs.length,
							},
						)
					return artError<ArtPaintDetails>(
						'图片交付未完成，请先核对这次交付。',
						{
							assetId: params.assetId,
							checkPassed: false,
							requestUncertain: true,
							referenceCount: assembledRefs.length,
						},
					)
				}
			}
		},
		present: paintPresenter(ctx, label),
	})
	return { ...artPaint, prepareArguments }
}
