import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import OpenAI, { toFile } from 'openai'
import type { ImagesResponse } from 'openai/resources/images.mjs'
import sharp from 'sharp'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import { imageChannel } from './channel'
import { imageDownloadUpstream } from './download'
import {
	type ImageCapability,
	type ImageConfig,
	type ImageResult,
	imageError,
	refusedImageStatus,
	unsupported,
} from './error'
import {
	imageDiagnostics,
	imageRetryDelay,
	isImageQueueTimeout,
	seedreamRefusal,
} from './refusal'
import { imageRequestTimeoutMs } from './render'
import { imageSize, resolveImageCapabilities } from './size'

export { deriveAccentFromImage, deriveAccentFromPixels } from './accent'
export { MattingUnavailableError, removeBackground } from './background'
export { imageQuotaPause, resumeImageQuota } from './channel'

export {
	type ImageCapability,
	type ImageConfig,
	type ImageResult,
	imageError,
} from './error'
export {
	type PostprocessOptions,
	type Profile,
	postprocess,
	type Runtime as PostprocessRuntime,
	resolveUpscale,
} from './postprocess'
export {
	type ImageDimensions,
	imageBatchCost,
	imageRenderer,
	type ModelOptions,
	type RenderImage,
} from './render'
export type { ImageCapabilities, ImageFamily } from './size'
export {
	imageCapabilities,
	imageSize,
	resolveImageCapabilities,
} from './size'

const imagePrompts = {
	generate: '画一个蓝色圆球，白色背景。',
	transparent: '画一个蓝色圆球，透明背景。',
	edit: '把图中的蓝色圆球改成红色。',
}

export async function hasTransparency(bytes: Uint8Array) {
	const image = sharp(bytes)
	if (!(await image.metadata()).hasAlpha) return false
	const { data, info } = await image.raw().toBuffer({ resolveWithObject: true })
	let transparent = 0
	for (let i = info.channels - 1; i < data.length; i += info.channels)
		if (data[i] === 0) transparent++
	return transparent / (info.width * info.height) >= 0.005
}

export async function testImage(
	config: ImageConfig,
	options: { cacheDir: string; signal?: AbortSignal; replay?: ReplayOptions },
) {
	const results = {} as Record<ImageCapability, ImageResult>
	const baseUrl = URL.parse(config.baseUrl)
	if (
		!baseUrl ||
		(baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') ||
		!config.apiKey ||
		!config.model
	) {
		for (const capability of ['generate', 'transparent', 'edit'] as const)
			results[capability] = {
				ok: false,
				error: {
					code: 'invalid_config',
					message: '请检查图片接口地址（HTTP 或 HTTPS）、Key 和模型名。',
				},
			}
		return results
	}
	const caps = resolveImageCapabilities(
		config.family,
		config.model,
		config.resolution,
	)
	const seedream = caps.family === 'seedream'
	const quality = caps.family === 'openai' ? { quality: config.quality } : {}
	const { width, height } = imageSize(caps, config.nativeMaxEdge)
	const channel = imageChannel(config)
	const upstream = options.replay?.fetch ?? globalThis.fetch
	const fetch = createReplayFetch({
		...options.replay,
		fetch: (input, init) => {
			channel.check()
			return upstream(input, init)
		},
	})
	const download = createReplayFetch({
		...options.replay,
		fetch: imageDownloadUpstream(config.baseUrl, options.replay?.fetch),
	})
	for (const capability of ['generate', 'transparent', 'edit'] as const) {
		try {
			options.signal?.throwIfAborted()
			const client = new OpenAI({
				baseURL: config.baseUrl,
				apiKey: config.apiKey,
				fetch: Object.assign(fetch, { Response }),
				maxRetries: 0,
				timeout: imageRequestTimeoutMs,
			})
			const common = {
				model: config.model,
				prompt: imagePrompts[capability],
				size: `${width}x${height}` as `${number}x${number}`,
			}
			const input =
				capability === 'edit'
					? await sharp(
							Buffer.from(
								'<svg width="32" height="32"><circle cx="16" cy="16" r="10" fill="blue"/></svg>',
							),
						)
							.png()
							.toBuffer()
					: undefined
			const request = { signal: options.signal }
			const probe = async () => {
				if (seedream) {
					const { data, response } = await client.images
						.generate(common, {
							...request,
							body: {
								...common,
								watermark: false,
								response_format: 'b64_json',
								...(capability === 'transparent'
									? { background: 'transparent', output_format: 'png' }
									: {}),
								...(input
									? {
											image: `data:image/png;base64,${input.toString('base64')}`,
										}
									: {}),
							},
						})
						.withResponse()
					const refusal = seedreamRefusal(data, response.headers)
					if (refusal) throw refusal
					return data
				}
				return input
					? await client.images.edit(
							{
								...common,
								n: 1,
								...quality,
								image: await toFile(input, 'test.png', { type: 'image/png' }),
							},
							request,
						)
					: await client.images.generate(
							{
								...common,
								n: 1,
								...quality,
								...(capability === 'transparent'
									? {
											background: 'transparent' as const,
											output_format: 'png' as const,
										}
									: {}),
							},
							request,
						)
			}
			let response: ImagesResponse
			for (let retries = 0; ; retries++) {
				try {
					response = await channel.run(config, options.signal, probe)
					break
				} catch (error) {
					if (!(error instanceof OpenAI.APIError) || retries >= 2) throw error
					if (!isImageQueueTimeout(error) && !refusedImageStatus(error.status))
						throw error
					const after = imageRetryDelay(error, retries, 500)
					if (after === undefined) throw error
					await channel.wait(after, options.signal)
				}
			}
			const image = response.data?.find((item) => item?.b64_json || item?.url)
			let bytes: Buffer
			if (image?.b64_json) bytes = Buffer.from(image.b64_json, 'base64')
			else if (image?.url) {
				try {
					const deadline = AbortSignal.timeout(90000)
					const signal = options.signal
						? AbortSignal.any([options.signal, deadline])
						: deadline
					const url = new URL(image.url)
					if (
						!['http:', 'https:'].includes(url.protocol) ||
						url.username ||
						url.password
					)
						throw new Error('Invalid image download URL')
					const response = await download(url, { signal })
					if (!response.ok) throw new Error('Image download failed')
					bytes = Buffer.from(await response.arrayBuffer())
				} catch (cause) {
					throw new OpenAI.APIConnectionError({
						message: 'Image download failed',
						cause: cause instanceof Error ? cause : undefined,
					})
				}
			} else throw new Error('Empty image response')
			if (
				capability === 'transparent' &&
				(!(await hasTransparency(bytes)) ||
					('background' in image && image.background !== 'transparent'))
			) {
				results[capability] = {
					ok: false,
					error: unsupported(capability, '（未返回足够的全透明像素）'),
				}
				continue
			}
			const png = await sharp(bytes).png().toBuffer()
			const thumbnail = await sharp(bytes)
				.resize({
					width: 256,
					height: 256,
					fit: 'inside',
					withoutEnlargement: true,
				})
				.webp()
				.toBuffer()
			options.signal?.throwIfAborted()
			await mkdir(options.cacheDir, { recursive: true })
			const id = randomUUID()
			const path = `${id}.png`
			const thumb = `${id}-thumb.webp`
			await writeFile(join(options.cacheDir, path), png)
			await writeFile(join(options.cacheDir, thumb), thumbnail)
			results[capability] = { ok: true, path, thumbnail: thumb }
		} catch (error) {
			const words =
				error instanceof OpenAI.APIError
					? imageDiagnostics(error, config).providerMessage
					: undefined
			results[capability] = {
				ok: false,
				error: imageError(error, capability, options.signal, words),
			}
		}
	}
	return results
}
