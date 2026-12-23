import { setTimeout as delay } from 'node:timers/promises'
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
import { imageDownloadUpstream } from './download'
import {
	type ImageCapability,
	type ImageConfig,
	imageError,
	imageHttpStatus,
	refusedImageStatus,
	safeImageRequestNumber,
	temporaryImageFailure,
} from './error'
import { imageSize, resolveImageCapabilities } from './size'

export const imageRequestTimeoutMs = 5 * 60_000

export type ImageDimensions = { width: number; height: number }
export type ModelOptions = {
	signal?: AbortSignal
	replay?: ReplayOptions
	requestKey?: string
	onAccepted?: (providerRef: string) => void
	onDispatch?: () => UsageReceipt
	checkpointUrl?: (url: string) => Promise<void>
	resumeUrl?: string
	confirmedTransientRetries?: number
	onRefusal?: () => void
	onRefusedRetry?: (message: string) => string
	onUncertainRetry?: (message: string) => string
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
	// One render invocation's metered dispatch accounting: the SDK retries
	// transient failures behind its own backoff, so a refusal surfacing here
	// lets the catch below rethrow the budget error itself instead of the
	// SDK's connection-error wrap.
	let budgetRefusal: SpendBudgetError | undefined
	const replay = checkedReplay(
		createReplayFetch(
			{
				...generationReplay,
				fetch: inheritSpendGuard(upstream, (input, init) => {
					if (!metered) return upstream(input, init)
					const request = new Request(input, init)
					// An SDK retry re-dispatches through this wrapper as a fresh
					// request; budget admission then runs per attempt, so a retry
					// can itself be refused when the budget is exhausted. Refusals
					// are recorded here because the SDK's retry backoff treats
					// every fetch rejection as a retryable connection failure —
					// including the SpendBudgetError, whose message would otherwise
					// be swallowed behind two paid-backoff retries.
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
					).catch((error) => {
						if (error instanceof SpendBudgetError) budgetRefusal = error
						throw error
					})
				}),
			},
			generationPositions,
		),
	)
	const metered = isSpendGuardedFetch(replay.fetch)
	let receipt: UsageReceipt | undefined
	return async (
		prompt: string,
		references: readonly Buffer[],
		target: ImageDimensions,
		transparent: boolean,
	): Promise<
		| { bytes: Buffer }
		| {
				error: CommandError
				referenceModerated?: true
				doNotRegenerate?: true
				generationRefused?: true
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
		let dispatches = 0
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
				stage === 'download' ? downloadStatus : imageHttpStatus(error)
			const http = status === undefined ? '' : `（HTTP ${status}）`
			const number = safeImageRequestNumber(
				providerRef ??
					(error instanceof OpenAI.APIError ? error.requestID : null),
			)
			const attempt = dispatches ? `已发送 ${dispatches} 次。` : ''
			const next =
				resultUnknown && (stage === 'request' || stage === 'response')
					? '重新画会再发一次请求。'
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
		async function downloadImage(value: string) {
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
				fetch: Object.assign(
					inheritSpendGuard(replay.fetch, (input, init) => {
						receipt =
							options.onDispatch?.() ??
							beginContextUsage(config.model, 'image', config)
						dispatches++
						return replay.fetch(input, init)
					}),
					{ Response },
				),
				timeout: imageRequestTimeoutMs,
				maxRetries:
					options.requestKey || options.confirmedTransientRetries !== undefined
						? 0
						: 2,
			})
			let retries = options.confirmedTransientRetries ?? 0
			let refusals = 0
			let resent = false
			let transientRetries =
				refs.length && !options.requestKey ? transientParameterRetries : 0
			// 下发语句从不携带流式参数，重载解析恒落在非流式的
			// APIPromise<ImagesResponse> 上。
			let generation!: APIPromise<ImagesResponse>
			for (;;) {
				const beforeDispatch = dispatches
				try {
					generation = seedream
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
					// APIPromise 在构造时就发出请求，拒绝只在兑现时抛出；必须在循环
					// 内兑现一次，参数抖动重试才有机会拦截本次失败。成功后外层复用
					// 同一 promise，不会重复下发。
					const raw = await generation.asResponse()
					generationSucceeded = raw.ok
					stage = 'response'
					providerRef = raw.headers.get('x-request-id')
					const body = await generation
					// 服务答复了却没给图，和断线一样补发一次。
					if (!body?.data?.some((d) => d.b64_json || d.url || 'error' in d))
						throw new EmptyImageResponse()
					if (providerRef) options.onAccepted?.(providerRef)
					break
				} catch (error) {
					if (replay.failure || budgetRefusal) throw error
					const status = imageHttpStatus(error)
					const failure = imageError(error, capability)
					const refused =
						refusedImageStatus(status) && failure.code === 'network'
					if (refused) {
						options.onRefusal?.()
						receipt?.({ imageCount: 0 })
					}
					signal?.throwIfAborted()
					const uncertain =
						dispatches > beforeDispatch &&
						options.onUncertainRetry &&
						// 答复了却没有图，多半再发也一样，只补一次；传到一半断了照常重发。
						(stage === 'response'
							? !resent || !(error instanceof EmptyImageResponse)
							: failure.code === 'network' && temporaryImageFailure(error))
					if (retries > 0 && (refused || uncertain)) {
						retries--
						const retryAfter =
							refused && error instanceof OpenAI.APIError
								? Number(error.headers?.get('retry-after'))
								: 0
						await delay(
							retryAfter > 0 && Number.isFinite(retryAfter)
								? retryAfter * 1000
								: refused || resent
									? // 限流和故障多按分钟计，没给等待时间时逐次拉长。
										5000 * 3 ** refusals++
									: 500,
							undefined,
							{ signal },
						)
						signal?.throwIfAborted()
						if (uncertain && options.onUncertainRetry) {
							resent = true
							requestKey = options.onUncertainRetry(
								diagnose(error, failure, false).message + '已自动补发。',
							)
						} else if (options.onRefusedRetry) {
							requestKey = options.onRefusedRetry(
								diagnose(error, failure, false).message,
							)
						}
						stage = 'request'
						generationSucceeded = false
						continue
					}
					if (
						!transientRetries ||
						!transientParameterRefusal(error, capability, signal)
					)
						throw error
					transientRetries--
					// 与 SDK 指数退避的首拍一致稍作等待；取消信号随等待抛出，
					// 经外层分类仍是 cancelled。
					await delay(500, undefined, { signal })
				}
			}
			const response = await generation
			const image = response.data?.[0] as
				| {
						b64_json?: string
						url?: string
						error?: { code: string; message: string }
				  }
				| undefined
			if (seedream && image?.error && !image.b64_json && !image.url) {
				generationSucceeded = false
				throw new OpenAI.APIError(
					400,
					image.error,
					image.error.message,
					new Headers(),
				)
			}
			const imageCount = response.data?.filter(
				(image) => image.b64_json || image.url,
			).length
			if (imageCount || response.usage)
				receipt?.({
					imageCount: imageCount || undefined,
					inputTokens: response.usage?.input_tokens,
					outputTokens: response.usage?.output_tokens,
				})
			if (image?.b64_json || image?.url) options.onImageReturned?.()
			if (image?.b64_json) {
				return { bytes: Buffer.from(image.b64_json, 'base64') }
			}
			if (image?.url) {
				stage = 'checkpoint'
				await options.checkpointUrl?.(image.url)
				return await downloadImage(image.url)
			}
			throw new EmptyImageResponse()
		} catch (error) {
			if (replay.failure) throw replay.failure
			if (
				error instanceof Error &&
				error.message.startsWith('Missing strict replay cassette:')
			)
				throw error
			// A budget refusal wrapped by the SDK's retry machinery surfaces as
			// an APIConnectionError after the backoff retries exhaust — rethrow
			// the SpendBudgetError itself so callers keep the budget semantics
			// (hard stop, not a retryable network failure).
			if (budgetRefusal) throw budgetRefusal
			const failure = imageError(error, capability, signal)
			const status = imageHttpStatus(error)
			const doNotRegenerate =
				(metered ||
					options.requestKey !== undefined ||
					options.confirmedTransientRetries !== undefined) &&
				(generationSucceeded ||
					(failure.code === 'network' &&
						(error instanceof OpenAI.APIConnectionError ||
							status === 408 ||
							status === 409 ||
							((status ?? 0) >= 500 && !refusedImageStatus(status)))))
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
				...(refusedImageStatus(status) &&
					failure.code === 'network' && { generationRefused: true }),
			}
		}
	}
}
