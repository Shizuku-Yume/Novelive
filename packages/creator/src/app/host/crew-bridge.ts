import { migrateWorkSettings, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { AgentRuntimeError, imageFailureInfo } from '../../agent-runtime'
import { contentCopy } from '../../cache-copy'
import type { ConfigStore, ModelRef } from '../../config'
import {
	type ArtImageEngine,
	type ArtImageRenderResult,
	type ArtToolsContext,
	evaluateWorkflowPlan,
	resolveCrewRoleModel,
	type SourceIndexPort,
	type WriterConfigStore,
} from '../../crew'
import { selectedPreset } from '../../crew/writer'
import {
	effectiveWork,
	preferences,
	writePreferences,
} from '../../domain/settings'
import { SourceIndex } from '../../domain/source'
import { isStorageError } from '../../fs-error'
import {
	buildTextModel,
	catalogCapabilities,
	hasTransparency,
	imageRenderer,
	imageSize,
	MattingUnavailableError,
	postprocess,
	removeBackground,
	resolveImageCapabilities,
} from '../../models'
import type { ReplayOptions } from '../../replay'
import type { StyleLibraryStore } from '../../style-library'
import { beginCrewUsage, usageConnections } from '../../usage'
import type { CrewAppDependencies } from '../runtime'
import { extractLocalEdit, padLocalEdit } from './local-edit-canvas'

function hasSourceParagraphTable(
	database: ConstructorParameters<typeof SourceIndex>[0],
): boolean {
	try {
		const row = database
			.prepare(
				"SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'source_paragraph' LIMIT 1",
			)
			.get()
		return row !== undefined
	} catch {
		return false
	}
}

export function createCrewModelResolver(
	config: ConfigStore,
): NonNullable<CrewAppDependencies['resolveModel']> {
	const resolve: NonNullable<CrewAppDependencies['resolveModel']> = async (
		role,
		context,
	) => {
		const current = await config.get()
		if ('configError' in current) {
			throw { code: 'invalid_config', message: '配置文件损坏，无法解析模型' }
		}
		const resolveDirectProvider = async (ref: ModelRef) => {
			const resolvedProvider = await config.resolveProviderModel(
				ref.providerId,
				ref.modelId,
			)
			if (resolvedProvider.kind !== 'text') {
				return undefined
			}
			const provider = current.providers.find((p) => p.id === ref.providerId)
			const rawProviderModel = provider?.models.find(
				(m) => m.id === ref.modelId,
			)
			const modelSupportsVision =
				rawProviderModel?.vision !== undefined
					? Boolean(rawProviderModel.vision)
					: resolvedProvider.vision ||
						Boolean(catalogCapabilities(resolvedProvider.connection)?.vision)
			if (role === 'art_supervisor' && !modelSupportsVision) {
				throw {
					code: 'vision_unsupported',
					message:
						'美术监修需要支持识图的模型，请更换支持识图的模型或调整设置。',
				}
			}
			const model = buildTextModel({
				...resolvedProvider.connection,
				thinkingLevel: ref.thinkingLevel,
				vision: modelSupportsVision,
			})
			if (provider)
				usageConnections.set(model, {
					providerId: provider.id,
					providerName: provider.name,
					connection: `${provider.name} / ${rawProviderModel?.label?.trim() || model.id}`,
				})
			return { model, apiKey: resolvedProvider.connection.apiKey }
		}
		const slotCheck = resolveCrewRoleModel(current, role, {
			workOverrides: context.workOverrides,
			stepBinding: context.stepBinding,
			isPainterVariant: context.isPainterVariant,
		})
		if (!slotCheck.ok) {
			throw {
				code:
					slotCheck.reason === 'vision_required'
						? 'vision_unsupported'
						: 'invalid_config',
				message: slotCheck.userMessage,
			}
		}
		if (slotCheck.directRef) {
			const direct = await resolveDirectProvider(slotCheck.directRef)
			if (direct) {
				return direct
			}
		}
		const connection = await config.resolveTextModel(slotCheck.slot)
		connection.thinkingLevel = slotCheck.resolved.thinkingLevel
		if (slotCheck.resolved.vision && connection.vision === undefined) {
			connection.vision = true
		}
		return {
			model: buildTextModel(connection),
			apiKey: connection.apiKey,
		}
	}
	// 预检与派发绑定同一个配置源。readCrewConfig 只返回脱敏快照，不能验证密钥。
	resolve.preflight = config.preflight
	return resolve
}

export function createCrewStyleReader(
	store: StyleLibraryStore,
	cacheDir: string,
): NonNullable<ArtToolsContext['listStyles']> {
	const memo = new Map<string, string>()
	const statuses = {
		analyzing: '分析中',
		review: '待核对',
		ready: '已入库',
		needs_attention: '需要处理',
	}
	return async (query, limit) => {
		const styles = (await store.list())
			.filter((style) => style.name.toLowerCase().includes(query.toLowerCase()))
			.slice(0, limit)
		const results = []
		for (const style of styles) {
			const samples = style.references.filter(
				(ref) => ref.sampleStatus === 'confirmed',
			)
			const cover = samples[0] ?? style.references[0]
			let thumbnailKey: string | undefined
			if (cover) {
				const path = store.referenceFilePath(style.id, cover.file)
				const file = await contentCopy(
					memo,
					cacheDir,
					path,
					path,
					'.webp',
					() =>
						sharp(path)
							.resize({
								width: 1280,
								height: 1280,
								fit: 'inside',
								withoutEnlargement: true,
							})
							.webp()
							.toBuffer(),
				)
				if (file)
					thumbnailKey = file.slice('production/'.length, -'.webp'.length)
			}
			results.push({
				name: style.name,
				status: statuses[style.status],
				confirmed: samples.length,
				thumbnailKey,
			})
		}
		return results
	}
}

export function createCrewToolContextFactory(deps: {
	listStyles?: ArtToolsContext['listStyles']
	config: ConfigStore
	onPreferenceChange?: (
		workId: string,
		revision: string,
		planRevision: string,
		changedFields: string[],
	) => void
	strictReplayOptions(): ReplayOptions | undefined
}): NonNullable<CrewAppDependencies['toolContextFactory']> {
	const { config, strictReplayOptions } = deps
	return async (ctx) => {
		const workDoc = await ctx.project.readOptional(
			projectFiles.work(ctx.volumeId, ctx.workId),
		)
		const cfg = await config.get()
		if ('configError' in cfg)
			throw { code: 'invalid_config', message: '配置不可读。' }
		const prefs = () => preferences(ctx.project, ctx.workId)
		const writerConfigStore: WriterConfigStore = {
			read: async () =>
				selectedPreset(
					await config.readWriterCatalog(),
					prefs().writerPresetId,
					prefs().writerOverride,
					await config.resolveWriterDefaults(),
				).writerSettings,
			update: (change, options) =>
				ctx.project.locks.withLock(`settings:${ctx.workId}`, async () => {
					const before = await writerConfigStore.read()
					const next = change(before)
					options?.signal?.throwIfAborted()
					const revision = ctx.project.store.runInTransaction(() => {
						const rev = writePreferences(ctx.project, ctx.workId, {
							writerOverride: next,
						})
						options?.onCommit?.(before)
						return rev
					})
					const plan = evaluateWorkflowPlan(ctx.project, {
						workId: ctx.workId,
						volumeId: ctx.volumeId,
					})
					deps.onPreferenceChange?.(
						ctx.workId,
						String(revision),
						plan.planRevision,
						['writer'],
					)
					return next
				}),
		}
		const migratedSettings = workDoc?.settings
			? migrateWorkSettings(
					effectiveWork(workDoc, prefs(), cfg.creationDefaults).settings,
				)
			: undefined
		const customMarks = migratedSettings?.customMarks
			? Object.keys(migratedSettings.customMarks)
			: undefined
		const targetDimensions =
			migratedSettings?.outputResolution === '4K'
				? {
						portrait: { width: 2048, height: 3072 },
						landscape: { width: 3840, height: 2160 },
					}
				: undefined
		const sourceIndex: SourceIndexPort | undefined = hasSourceParagraphTable(
			ctx.project.database,
		)
			? new SourceIndex(ctx.project.database)
			: undefined
		const engine = {
			async getReferenceLimit() {
				const { family, model, resolution } = await config.resolveImageModel()
				return resolveImageCapabilities(family, model, resolution)
					.referenceLimit
			},
			postprocessEnabled: false,
			async renderImage(
				req:
					| Parameters<ArtImageEngine['renderImage']>[0]
					| Parameters<NonNullable<ArtImageEngine['resumeImage']>>[0],
			): Promise<ArtImageRenderResult> {
				let sent = false
				let refused = false
				const refuse = () => {
					if (refused || req.resumeImage) return
					refused = true
					req.onRefusal?.()
				}
				try {
					req.signal?.throwIfAborted()
					const baseImageConfig = await config.resolveImageModel()
					const baseUrl = URL.parse(baseImageConfig.baseUrl)
					const resumeBytes = req.resumeImage && 'bytes' in req.resumeImage
					if (
						!resumeBytes &&
						(!baseUrl ||
							(baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') ||
							(!req.resumeImage &&
								(!baseImageConfig.apiKey || !baseImageConfig.model.trim())))
					) {
						throw new AgentRuntimeError({
							code: 'invalid_state',
							title: '图片模型未配置',
							message:
								'请先在设置中配置图片接口地址（HTTP 或 HTTPS）、API Key 和模型名。',
							suggestion: '前往设置页完成图片模型配置后重试。',
							actions: ['open_settings'],
							retryable: false,
						})
					}
					const effectiveQuality =
						req.quality === 'hd'
							? 'high'
							: req.quality === 'standard'
								? 'medium'
								: baseImageConfig.quality
					const effectiveImageConfig = {
						...baseImageConfig,
						quality: effectiveQuality,
					}
					const caps = resolveImageCapabilities(
						effectiveImageConfig.family,
						effectiveImageConfig.model,
						effectiveImageConfig.resolution,
					)
					const portrait = req.height > req.width
					const requestSize = imageSize(
						caps,
						effectiveImageConfig.nativeMaxEdge,
						portrait,
					)
					// 配置在准备和发送之间变化时，不能静默截去提示词和快照中已有的图片；
					// 这是准备后失败的已知原因，不算请求结果未知。
					if (!req.resumeImage && req.references.length > caps.referenceLimit)
						throw new AgentRuntimeError({
							code: 'invalid_state',
							title: '图片模型配置已变化',
							message: '模型参考图上限已变化，请重新绘制。',
							suggestion: '请重新发起绘制，将按当前模型上限重新组装参考图。',
							actions: ['retry'],
							retryable: true,
						})
					const refPngs = req.resumeImage
						? []
						: await Promise.all(
								req.references.map(async (ref) => {
									req.signal?.throwIfAborted()
									if (req.localEdit && ref.role === 'base')
										return padLocalEdit(ref.bytes, req, requestSize)
									const meta = await sharp(ref.bytes).metadata()
									if (meta.format === 'png') {
										return ref.bytes
									}
									return sharp(ref.bytes).png().toBuffer()
								}),
							)
					req.signal?.throwIfAborted()
					let requestKey = req.requestKey
					const { onRefusedRetry } = req
					const render = imageRenderer(effectiveImageConfig, {
						signal: req.signal,
						requestKey: req.requestKey,
						onAccepted: req.onAccepted,
						onRefusal: () => {
							sent = false
							refuse()
						},
						confirmedTransientRetries: onRefusedRetry
							? effectiveImageConfig.retries
							: 0,
						onRefusedRetry:
							onRefusedRetry &&
							((message) => {
								sent = false
								requestKey = onRefusedRetry(message.split('原话：', 1)[0])
								refused = false
								return requestKey
							}),
						dispatchSignal: req.dispatchSignal,
						checkpointImage: req.checkpoint,
						resumeUrl:
							req.resumeImage && 'url' in req.resumeImage
								? req.resumeImage.url
								: undefined,
						onDispatch: () => {
							if (
								req.localEdit &&
								ctx.project.store.getAsset(
									ctx.workId,
									req.localEdit.baseAssetId,
								)?.currentContent?.contentId !== req.localEdit.contentId
							)
								throw new AgentRuntimeError({
									code: 'invalid_state',
									title: '基准背景已更换',
									message: '局部变化的基准背景已更换，未发送绘图请求。',
									suggestion: '请重新看图并框定范围。',
									actions: ['none'],
									retryable: false,
								})
							const usage = beginCrewUsage(ctx.project, {
								requestKey,
								kind: 'image',
								workId: ctx.workId,
								sessionId: ctx.sessionId,
								role: ctx.role,
								model: effectiveImageConfig.model,
								connection:
									usageConnections.get(baseImageConfig)?.connection ??
									effectiveImageConfig.baseUrl,
							})
							sent = true
							return usage
						},
						replay: strictReplayOptions(),
					})
					const rendered =
						req.resumeImage && 'bytes' in req.resumeImage
							? { bytes: req.resumeImage.bytes }
							: await render(req.prompt, refPngs, requestSize, req.transparent)
					if ('error' in rendered) {
						const { error, statusCode, details } = rendered
						if (error.code === 'cancelled' || req.signal?.aborted) {
							throw (
								req.signal?.reason ??
								new DOMException('图片生成已取消。', 'AbortError')
							)
						}
						if (rendered.doNotRegenerate) {
							throw new AgentRuntimeError({
								code: 'network_error',
								statusCode,
								details,
								title: '图片请求未完成交付',
								message: error.message,
								suggestion: '请先核对这张图的结果，重新生成可能再次收费。',
								actions: ['none'],
								retryable: false,
							})
						}
						if (error.code === 'moderation') {
							return {
								bytes: Buffer.alloc(0),
								refusal: true,
								refusalReason: error.message,
								refusalInfo: imageFailureInfo(rendered),
							}
						}
						refuse()
						if (error.code === 'auth') {
							throw new AgentRuntimeError({
								code: 'auth_failed',
								statusCode,
								details,
								title: '图片模型鉴权失败',
								message: error.message,
								suggestion: '请检查图片接口地址、API Key 和模型名。',
								actions: ['open_settings', 'switch_model'],
								retryable: false,
							})
						}
						if (details?.imagePause) {
							const quota = details.imagePause === 'quota'
							throw new AgentRuntimeError({
								code: quota ? 'insufficient_balance' : 'rate_limited',
								statusCode,
								details,
								title: quota ? '图片额度不足' : '图片服务连续限流',
								message: error.message,
								suggestion: '等服务恢复后继续，或换一个图片模型。',
								actions: ['switch_model', 'retry'],
								retryable: false,
							})
						}
						if (rendered.generationRefused) {
							throw new AgentRuntimeError({
								code: 'rate_limited',
								statusCode,
								details,
								title: '图片服务未受理绘制',
								message: `${error.message}请等服务恢复后再继续这张图。`,
								suggestion: '等待服务恢复后再继续这张图。',
								actions: ['retry'],
								retryable: true,
							})
						}
						if (error.code === 'not_found' || error.code === 'unsupported') {
							throw new AgentRuntimeError({
								code: 'model_unsupported',
								statusCode,
								details,
								title: '图片模型不可用',
								message: error.message,
								suggestion: '请检查图片模型名称或更换支持当前能力的模型。',
								actions: ['open_settings', 'switch_model'],
								retryable: false,
							})
						}
						throw new AgentRuntimeError({
							code:
								error.code === 'insufficient_balance'
									? error.code
									: error.code === 'validation'
										? 'invalid_output'
										: 'invalid_state',
							statusCode,
							details,
							title: '图片生成失败',
							message: error.message,
							suggestion: '请检查图片模型配置后重试。',
							actions: ['open_settings', 'retry'],
							retryable: false,
						})
					}

					const processImage = async (input: Buffer) => {
						let workingBytes = input
						if (req.transparent && !(await hasTransparency(workingBytes))) {
							try {
								workingBytes = await removeBackground(workingBytes, req.signal)
							} catch (error) {
								if (!(error instanceof MattingUnavailableError)) {
									throw error
								}
							}
						}

						req.signal?.throwIfAborted()
						const meta = await sharp(workingBytes).metadata()
						if (req.localEdit) return extractLocalEdit(workingBytes, req, meta)
						const fit =
							meta.width &&
							meta.height &&
							Math.abs(
								meta.width / meta.height / (req.width / req.height) - 1,
							) <= 0.01
								? 'fill'
								: 'cover'
						const processed = await postprocess(
							workingBytes,
							{
								mode: 'off',
								tier: 'anime',
								target: { width: req.width, height: req.height },
								fit,
							},
							{ signal: req.signal },
						)
						req.signal?.throwIfAborted()
						return sharp(processed).webp({ quality: 92 }).toBuffer()
					}
					const images: Buffer[] = []
					let failure: unknown
					for (const image of [
						rendered.bytes,
						...(rendered.additionalImages ?? []),
					]) {
						req.signal?.throwIfAborted()
						try {
							images.push(await processImage(image))
						} catch (error) {
							if (req.signal?.aborted || isStorageError(error)) throw error
							failure = error
						}
					}
					if (!images.length)
						throw new AgentRuntimeError(
							{
								code: 'network_error',
								title: '图片请求未完成交付',
								message: '图片已返回，但处理本地绘图结果失败。',
								suggestion: '请继续处理已有结果，不要重新绘制。',
								actions: ['none'],
								retryable: false,
							},
							failure,
						)
					return {
						bytes: images[0],
						...(images.length > 1 && { additionalImages: images.slice(1) }),
						mimeType: 'image/webp',
					}
				} catch (error) {
					if (!sent && !req.resumeImage) {
						refuse()
						req.dispatchSignal?.throwIfAborted()
					}
					throw error
				}
			},
		} satisfies ArtImageEngine
		const imageEngine: ArtImageEngine = {
			...engine,
			resumeImage: engine.renderImage,
		}
		return {
			project: ctx.project,
			workId: ctx.workId,
			volumeId: ctx.volumeId,
			imageEngine,
			listStyles: deps.listStyles,
			writerConfigStore,
			readTextConcurrency: () => config.resolveTextConcurrency(),
			roleSettings: cfg.production.roleSettings,
			readRoleSettings: async () => {
				const current = await config.get()
				if ('configError' in current)
					throw { code: 'invalid_config', message: '配置不可读。' }
				return current.production.roleSettings
			},
			creationDefaults: cfg.creationDefaults,
			workflowPresets: cfg.workflowPresets,
			onPreferenceChange: deps.onPreferenceChange,
			...(customMarks ? { customMarks } : {}),
			...(targetDimensions ? { targetDimensions } : {}),
			...(sourceIndex ? { sourceIndex } : {}),
		}
	}
}
