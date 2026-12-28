import { calculateCost } from '@earendil-works/pi-ai'
import {
	getBuiltinImageModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import OpenAI, { type APIPromise, toFile } from 'openai'
import type { ImagesResponse } from 'openai/resources/images.mjs'
import type { CommandError } from '../../contract'
import {
	beginContextUsage,
	SpendBudgetError,
	type UsageReceipt,
} from '../../infra/usage'
import {
	createReplayFetch,
	inheritSpendGuard,
	isSpendGuardedFetch,
	type ReplayOptions,
} from '../../replay'
import { imageChannel } from './channel'
import { imageDownloadUpstream } from './download'
import {
	type ImageCapability,
	type ImageConfig,
	imageError,
	imageHttpStatus,
	refusedImageStatus,
	safeImageRequestNumber,
} from './error'
import {
	ImagePaused,
	imageDiagnostics,
	imageRetryDelay,
	isImageQueueTimeout,
	quotaMessage,
	seedreamRefusal,
} from './refusal'
import { imageSize, resolveImageCapabilities } from './size'

export const imageRequestTimeoutMs = 5 * 60_000

export type ImageDimensions = { width: number; height: number }
export type ModelOptions = {
	signal?: AbortSignal
	replay?: ReplayOptions
	requestKey?: string
	onAccepted?: (providerRef: string) => void
	beforeDispatch?: () => Promise<void>
	onDispatch?: () => UsageReceipt
	checkpointUrl?: (url: string) => Promise<void>
	checkpointImage?: (
		image: { url: string } | { bytes: Buffer },
		index: number,
	) => Promise<void>
	resumeUrl?: string
	confirmedTransientRetries?: number
	onRefusal?: () => void
	onRefusedRetry?: (message: string) => string
	dispatchSignal?: AbortSignal
	onImageReturned?: () => void
}
export type RenderImage = ReturnType<typeof imageRenderer>

function checkedReplay(fetch: typeof globalThis.fetch) {
	let failure: unknown
	return {
		get failure() {
			return failure
		},
		fetch: inheritSpendGuard(fetch, async (input, init) => {
			try {
				return await fetch(input, init)
			} catch (error) {
				if (
					error instanceof SpendBudgetError ||
					(error instanceof Error &&
						error.message.startsWith('Missing strict replay cassette:'))
				)
					failure = error
				throw error
			}
		}),
	}
}

/**
 * Cost of one image batch in USD, or null when the row is honestly
 * unpriced. The pi-ai catalog prices the image endpoints it knows per
 * token (openrouter gemini-image class), so a response that reports token
 * usage can be priced at those rates — applied to the input/output totals
 * the endpoint reports, the same totals-only resolution the provider's
 * billing summary publishes. Flat per-image endpoints (seedream class)
 * report no token usage and carry no catalog rate card, so their rows
 * stay unpriced rather than guessing.
 */
export function imageBatchCost(
	model: string,
	usage: { input_tokens?: number; output_tokens?: number } | undefined,
): number | null {
	if (!usage?.input_tokens && !usage?.output_tokens) return null
	for (const provider of getBuiltinProviders()) {
		const entry = getBuiltinImageModels(provider).find(
			(candidate) => candidate.id === model,
		)
		if (!entry) continue
		const { cost } = entry
		if (!cost.input && !cost.output && !cost.cacheRead && !cost.cacheWrite)
			return null
		// The endpoint reports no cache breakdown, so every input token is
		// priced at the full input rate — the same totals-only resolution the
		// provider's billing summary publishes. calculateCost applies any
		// tiered rates the catalog entry may carry.
		return calculateCost(entry, {
			input: usage.input_tokens ?? 0,
			output: usage.output_tokens ?? 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}).total
	}
	return null
}

class EmptyImageResponse extends Error {}

function imageSource(item: { b64_json?: string; url?: string }) {
	if (typeof item?.b64_json === 'string' && item.b64_json) return item.b64_json
	if (typeof item?.url === 'string' && item.url) return { url: item.url }
}

export function imageRenderer(
	config: ImageConfig,
	options: ModelOptions,
	generationReplay = options.replay,
) {
	const generationPositions = new Map<string, number>()
	const downloadPositions = new Map<string, number>()
	return (
		prompt: string,
		refs: readonly Buffer[],
		size: ImageDimensions,
		transparent: boolean,
	) =>
		imageRequest(
			config,
			options,
			generationReplay,
			generationPositions,
			downloadPositions,
		)(prompt, refs, size, transparent)
}

/**
 * 编辑端点偶发地对已知合法的尺寸与图片参数回 400 InvalidParameter（同一份
 * 参数稍后重放即可成功），而 SDK 的重试只覆盖 408/409/429/5xx 与连接错误，
 * 从不重试 400。该错误先按真实分类抛出，由调用方据此追加有界重试。
 */
function transientParameterRefusal(
	error: unknown,
	capability: ImageCapability,
	signal?: AbortSignal,
): boolean {
	if (!(error instanceof OpenAI.APIError) || error.status !== 400) return false
	const detail = `${error.code ?? ''} ${error.message}`
	if (
		!/size|background|quality|output_format/i.test(`${detail} ${error.param}`)
	)
		return false
	// 审核误报按 moderation 分类，不属于可重试的参数抖动。中止信号
	// 一并传入——与外层失败分类（imageError(error, capability, signal)）
	// 同一口径，中止出的 400 不会被误判成可重试的参数抖动。
	if (imageError(error, capability, signal).code !== 'unsupported') return false
	return true
}

/** 参数抖动重试上限：首轮正常下发加一次重试，仍失败则维持 unsupported 终态。 */
const transientParameterRetries = 1

function imageRequest(
	config: ImageConfig,
	options: ModelOptions,
	generationReplay: ReplayOptions | undefined,
	generationPositions: Map<string, number>,
	downloadPositions: Map<string, number>,
) {
	const caps = resolveImageCapabilities(
		config.family,
		config.model,
		config.resolution,
	)
	const seedream = caps.family === 'seedream'
	const quality = caps.family === 'openai' ? { quality: config.quality } : {}
	const upstream = generationReplay?.fetch ?? globalThis.fetch
	let dispatches = 0
	let awaitingResult = false
	const channel = imageChannel(config)
	const waitSignal =
		options.dispatchSignal && options.signal
			? AbortSignal.any([options.dispatchSignal, options.signal])
			: (options.dispatchSignal ?? options.signal)
	let receipt: UsageReceipt | undefined
	let dispatchFailure: unknown
	async function validate(check: () => Promise<void>) {
		waitSignal?.throwIfAborted()
		try {
			await check()
		} catch (error) {
			// SDK 会把 fetch 的异常包装成网络错误；本地校验失败不能重试。
			dispatchFailure = error
			throw error
		}
	}
	function dispatch() {
		waitSignal?.throwIfAborted()
		channel.check()
		receipt =
			options.onDispatch?.() ?? beginContextUsage(config.model, 'image', config)
		dispatches++
		awaitingResult = true
	}
	const replay = checkedReplay(
		createReplayFetch(
			{
				...generationReplay,
				onReplay: async (request, response) => {
					if (options.beforeDispatch) await validate(options.beforeDispatch)
					dispatch()
					return generationReplay?.onReplay?.(request, response)
				},
				fetch: inheritSpendGuard(upstream, async (input, init) => {
					// 预算排队和录制准备均可异步等待。只在真正发送时检查插话并记账。
					if (options.beforeDispatch) await validate(options.beforeDispatch)
					dispatch()
					if (!metered) return upstream(input, init)
					const request = new Request(input, init)
					return upstream(
						new Request(request, {
							signal: AbortSignal.any(
								[
									options.signal,
									AbortSignal.timeout(imageRequestTimeoutMs),
								].filter(
									(signal): signal is AbortSignal => signal !== undefined,
								),
							),
						}),
					)
				}),
			},
			generationPositions,
		),
	)
	const metered = isSpendGuardedFetch(replay.fetch)
	return async (
		prompt: string,
		references: readonly Buffer[],
		target: ImageDimensions,
		transparent: boolean,
	): Promise<
		| { bytes: Buffer; additionalImages?: Buffer[] }
		| {
				error: CommandError
				referenceModerated?: true
				doNotRegenerate?: true
				generationRefused?: true
				statusCode?: number
				details?: Record<string, string | number>
		  }
	> => {
		const refs =
			caps.native && references.length > caps.referenceLimit
				? references.slice(0, caps.referenceLimit)
				: references
		// Editor redraws pass the final canvas, not an API request size.
		const size = caps.native
			? imageSize(caps, config.nativeMaxEdge, target.height > target.width)
			: target
		const capability: ImageCapability = refs.length
			? 'edit'
			: transparent
				? 'transparent'
				: 'generate'
		const parameters = {
			model: config.model,
			prompt,
			size: `${size.width}x${size.height}` as const,
		}
		const signal = options.signal
		const output = transparent
			? ({ background: 'transparent', output_format: 'png' } as const)
			: {}
		let requestKey = options.requestKey
		const requestOptions = () => ({
			signal,
			...(requestKey ? { headers: { 'X-Client-Request-Id': requestKey } } : {}),
			...(metered
				? {
						// Budget admission precedes the metered network deadline.
						timeout: 600_000,
					}
				: {}),
		})
		let stage: 'request' | 'response' | 'checkpoint' | 'download' =
			options.resumeUrl === undefined ? 'request' : 'download'
		let downloadStatus: number | undefined
		let providerRef: string | null = null
		function diagnose(
			error: unknown,
			failure: CommandError,
			resultUnknown: boolean,
		): CommandError {
			if (failure.code === 'cancelled') return failure
			const status =
				stage === 'download'
					? downloadStatus
					: error instanceof ImagePaused && dispatches
						? error.pause.statusCode
						: imageHttpStatus(error)
			const http = status === undefined ? '' : `（HTTP ${status}）`
			const number = safeImageRequestNumber(
				providerRef ??
					(error instanceof OpenAI.APIError ? error.requestID : null),
			)
			const attempt = dispatches ? `已发送 ${dispatches} 次。` : ''
			const next =
				resultUnknown && (stage === 'request' || stage === 'response')
					? '本次可能已计费，重新画可能再次收费。'
					: ''
			const message =
				stage === 'download'
					? `图片已返回，但下载未完成${http}。`
					: stage === 'checkpoint'
						? '图片已返回，但保存本地交付凭据失败。'
						: stage === 'response' && failure.code === 'internal'
							? error instanceof EmptyImageResponse
								? '图片服务答复了，但没有给出图片。'
								: '图片传到一半断了，没有收完整。'
							: `${failure.message.replace(/。$/, '')}${http}。`
			return {
				code: stage === 'download' ? 'network' : failure.code,
				message:
					message + attempt + (number ? `请求编号：${number}。` : '') + next,
			}
		}
		async function downloadImage(value: string, index = 0) {
			const result = await fetchImage(value)
			stage = 'checkpoint'
			await options.checkpointImage?.(result, index)
			return result
		}
		async function fetchImage(value: string) {
			stage = 'download'
			const url = new URL(value)
			if (url.origin === 'https://relay.invalid') {
				const relay = new URL(config.baseUrl)
				url.protocol = relay.protocol
				url.host = relay.host
			}
			const download = createReplayFetch(
				{
					...generationReplay,
					fetch: imageDownloadUpstream(
						config.baseUrl,
						generationReplay?.fetch,
						options.resumeUrl === undefined,
					),
					spend: undefined,
				},
				downloadPositions,
			)
			const deadline = AbortSignal.timeout(90_000)
			const downloadSignal = signal
				? AbortSignal.any([signal, deadline])
				: deadline
			// Downloads retry by error category regardless of spend metering:
			// connection failures, timeouts, 429 and 5xx are transient; other
			// statuses are definitive.
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					downloadStatus = undefined
					const response = await download(url, {
						signal: downloadSignal,
					})
					if (response.ok) {
						const bytes = Buffer.from(await response.arrayBuffer())
						return { bytes }
					}
					downloadStatus = response.status
					await response.body?.cancel()
					if (response.status < 500 && response.status !== 429) break
				} catch (error) {
					downloadSignal.throwIfAborted()
					if (attempt === 2) throw error
				}
			}
			throw new OpenAI.APIConnectionError({
				message: 'Image download failed',
			})
		}
		let generationSucceeded = options.resumeUrl !== undefined
		try {
			signal?.throwIfAborted()
			if (options.resumeUrl !== undefined)
				return await downloadImage(options.resumeUrl)
			const editFiles =
				!seedream && refs.length
					? await Promise.all(
							refs.map((ref, index) =>
								toFile(ref, `ref-${index + 1}.png`, { type: 'image/png' }),
							),
						)
					: undefined
			const client = new OpenAI({
				baseURL: config.baseUrl,
				apiKey: config.apiKey,
				fetch: Object.assign(replay.fetch, { Response }),
				timeout: imageRequestTimeoutMs,
				// SDK 还会重试超时、断线和网关错误。付费请求只能在明确拒绝后重发。
				maxRetries: 0,
			})
			let retries =
				options.confirmedTransientRetries ??
				(options.requestKey ? 0 : config.retries)
			let refusals = 0
			let transientRetries =
				refs.length && !options.requestKey ? transientParameterRetries : 0
			let retryMessage: string | undefined
			// 下发语句从不携带流式参数，重载解析恒落在非流式的
			// APIPromise<ImagesResponse> 上。
			const generate = async () => {
				if (retryMessage && options.onRefusedRetry) {
					requestKey = options.onRefusedRetry(retryMessage)
					retryMessage = undefined
				}
				const generation: APIPromise<ImagesResponse> = seedream
					? client.images.generate(parameters, {
							...requestOptions(),
							body: {
								...parameters,
								...output,
								watermark: false,
								response_format: 'b64_json',
								...(refs.length
									? {
											image: refs.map(
												(ref) =>
													`data:image/png;base64,${ref.toString('base64')}`,
											),
										}
									: {}),
							},
						})
					: editFiles
						? client.images.edit(
								{
									...parameters,
									...output,
									n: 1,
									...quality,
									image: editFiles,
								},
								requestOptions(),
							)
						: client.images.generate(
								{ ...parameters, ...output, n: 1, ...quality },
								requestOptions(),
							)
				// 读完整个响应再释放位置；下载和处理不占生成位置。
				const raw = await generation.asResponse()
				generationSucceeded = raw.ok
				stage = 'response'
				providerRef = raw.headers.get('x-request-id')
				if (!seedream && providerRef) options.onAccepted?.(providerRef)
				const body = await generation
				if (seedream) {
					const refusal = seedreamRefusal(body, raw.headers)
					// 已受理后才发现的单图错误仍有可核对的服务商回执。
					if (
						providerRef &&
						(!refusal ||
							(!isImageQueueTimeout(refusal) && !quotaMessage(refusal)))
					)
						options.onAccepted?.(providerRef)
					if (refusal) {
						generationSucceeded = false
						throw refusal
					}
				}
				if (
					!body?.data?.some(
						(d) =>
							imageSource(d) || (d && typeof d === 'object' && 'error' in d),
					)
				)
					throw new EmptyImageResponse()
				return body
			}
			let response: ImagesResponse
			for (;;) {
				try {
					response = await channel.run(config, waitSignal, generate)
					break
				} catch (error) {
					if (dispatchFailure || replay.failure) throw error
					const status = imageHttpStatus(error)
					const failure = imageError(error, capability)
					const queueTimeout = isImageQueueTimeout(error)
					const refused =
						queueTimeout ||
						(refusedImageStatus(status) && failure.code === 'network')
					if (awaitingResult && (refused || error instanceof ImagePaused)) {
						awaitingResult = false
						options.onRefusal?.()
						receipt?.({ imageCount: 0 })
					}
					if (error instanceof ImagePaused) throw error
					waitSignal?.throwIfAborted()
					const retryAfter =
						retries > 0 && refused
							? imageRetryDelay(error, refusals)
							: undefined
					if (retryAfter !== undefined) {
						retries--
						await channel.wait(retryAfter, waitSignal)
						refusals++
						waitSignal?.throwIfAborted()
						if (options.onRefusedRetry)
							retryMessage = diagnose(error, failure, false).message
						stage = 'request'
						generationSucceeded = false
						continue
					}
					if (
						stage !== 'request' ||
						!transientRetries ||
						!transientParameterRefusal(error, capability, signal)
					)
						throw error
					transientRetries--
					// 与 SDK 指数退避的首拍一致稍作等待；取消信号随等待抛出，
					// 经外层分类仍是 cancelled。
					awaitingResult = false
					await channel.wait(500, waitSignal)
				}
			}
			const data = response.data ?? []
			const images: (string | { url: string })[] = []
			for (const item of data) {
				const source = imageSource(item)
				if (source) images.push(source)
			}
			// Count the provider's returned items once, independent of local delivery.
			if (images.length || response.usage)
				receipt?.({
					imageCount: images.length || undefined,
					inputTokens: response.usage?.input_tokens,
					outputTokens: response.usage?.output_tokens,
				})
			if (!images.length) throw new EmptyImageResponse()
			options.onImageReturned?.()

			// Freeze the whole response before a slow download. A saved URL and its
			// downloaded bytes share a slot, never another image's checkpoint.
			const saved: {
				image: { url: string } | { bytes: Buffer }
				index: number
			}[] = []
			let failure: unknown
			stage = 'checkpoint'
			for (const [index, item] of images.entries()) {
				const image =
					typeof item === 'string'
						? { bytes: Buffer.from(item, 'base64') }
						: item
				try {
					await options.checkpointImage?.(image, index)
					if ('url' in image && !index) await options.checkpointUrl?.(image.url)
					saved.push({ image, index })
				} catch (error) {
					failure = error
				}
			}
			const results: Buffer[] = []
			for (const { image, index } of saved) {
				signal?.throwIfAborted()
				try {
					if ('bytes' in image) results.push(image.bytes)
					else results.push((await downloadImage(image.url, index)).bytes)
				} catch (error) {
					if (
						error instanceof Error &&
						error.message.startsWith('Missing strict replay cassette:')
					)
						throw error
					failure = error
				}
			}
			signal?.throwIfAborted()
			if (!results.length) throw failure
			return {
				bytes: results[0],
				...(results.length > 1 && { additionalImages: results.slice(1) }),
			}
		} catch (error) {
			if (dispatchFailure) throw dispatchFailure
			if (replay.failure) throw replay.failure
			if (
				error instanceof Error &&
				error.message.startsWith('Missing strict replay cassette:')
			)
				throw error
			const details =
				error instanceof OpenAI.APIError
					? imageDiagnostics(error, config)
					: undefined
			const failure = imageError(
				error,
				capability,
				awaitingResult ? signal : waitSignal,
				details?.providerMessage,
			)
			const status = imageHttpStatus(error)
			const doNotRegenerate =
				generationSucceeded ||
				(awaitingResult &&
					!refusedImageStatus(status) &&
					(status === undefined ||
						status === 408 ||
						status === 409 ||
						status >= 500))
			const referenceModerated =
				failure.code === 'moderation' &&
				error instanceof OpenAI.APIError &&
				/^InputImage(?:SensitiveContentDetected|RiskDetection)(?:\.|$)/i.test(
					error.code ?? '',
				)
			return {
				error: diagnose(error, failure, doNotRegenerate),
				...(doNotRegenerate && { doNotRegenerate: true }),
				...(referenceModerated && { referenceModerated: true }),
				...((refusedImageStatus(status) ||
					isImageQueueTimeout(error) ||
					error instanceof ImagePaused) &&
					failure.code === 'network' && { generationRefused: true }),
				...(error instanceof ImagePaused
					? { details: error.pause.details, statusCode: error.pause.statusCode }
					: error instanceof OpenAI.APIError && status
						? { details, statusCode: status }
						: {}),
			}
		}
	}
}
