import type { Context, ImageContent } from '@earendil-works/pi-ai'
import sharp from 'sharp'

export type LlmImageMimeType =
	| 'image/jpeg'
	| 'image/png'
	| 'image/webp'
	| 'image/gif'

export type PreparedLlmImage = {
	bytes: Buffer
	mimeType: LlmImageMimeType
	wasTransparent: boolean
}

export type PrepareLlmImageOptions = {
	/** 长边像素上限；默认 1536。 */
	maxEdge?: number
	/** 单图原始字节上限（base64 约 1.33×）；默认 1 MiB。 */
	maxBytes?: number
	/** 已达标的常见格式不透明小图直接透传的阈值；默认 256 KiB。 */
	passthroughBytes?: number
	/** 初始 JPEG 质量；默认 85。 */
	quality?: number
	/** 透明底铺底色；默认 #ffffff，审核对比可传 #e5e5e5。 */
	background?: string
	/** 是否对合规尺寸的小透明图也强制铺底（压缩转 JPEG 时始终会铺底）；默认 false。 */
	flattenAlpha?: boolean
}

export const llmImageDefaults = {
	maxEdge: 1536,
	maxBytes: 1024 * 1024,
	passthroughBytes: 256 * 1024,
	quality: 85,
	background: '#ffffff',
	/** 单次语言模型请求内所有图片 base64 总量兜底上限（12 MiB ≈ 9 MiB 原始字节）。 */
	maxTotalBase64Bytes: 12 * 1024 * 1024,
} as const

function formatToMime(
	format: string | undefined,
): LlmImageMimeType | undefined {
	switch (format) {
		case 'jpeg':
			return 'image/jpeg'
		case 'png':
			return 'image/png'
		case 'webp':
			return 'image/webp'
		case 'gif':
			return 'image/gif'
		default:
			return undefined
	}
}

/**
 * 统一压缩准备要发送给语言/视觉模型的图片（不用于图片生成模型）：
 * - 已足够小、尺寸合规且不需去透明的常见格式直接透传，避免无意义重编码；
 * - 其余图片按长边等比缩放、透明底铺实色后转 mozjpeg，超预算时逐级降质量/尺寸，
 *   防止 4K 原图或无损 PNG/WebP 撑爆上游请求体限制。
 */
export async function prepareLlmImage(
	bytes: Buffer | Uint8Array,
	options: PrepareLlmImageOptions = {},
): Promise<PreparedLlmImage> {
	const input = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
	const maxEdge = options.maxEdge ?? llmImageDefaults.maxEdge
	const maxBytes = options.maxBytes ?? llmImageDefaults.maxBytes
	const passthroughBytes = Math.min(
		options.passthroughBytes ?? llmImageDefaults.passthroughBytes,
		maxBytes,
	)
	const quality = options.quality ?? llmImageDefaults.quality
	const background = options.background ?? llmImageDefaults.background
	const flattenAlpha = options.flattenAlpha ?? false

	const metadata = await sharp(input).metadata()
	const width = metadata.width ?? 0
	const height = metadata.height ?? 0
	const hasAlpha = Boolean(metadata.hasAlpha)
	const mime = formatToMime(metadata.format)
	const needsResize = width > maxEdge || height > maxEdge
	const needsFlatten = flattenAlpha && hasAlpha

	if (
		!needsResize &&
		!needsFlatten &&
		mime !== undefined &&
		input.length <= passthroughBytes
	) {
		return { bytes: input, mimeType: mime, wasTransparent: hasAlpha }
	}

	if (!needsResize && needsFlatten && input.length <= passthroughBytes) {
		const flattenedPng = await sharp(input)
			.flatten({ background })
			.png()
			.toBuffer()
		if (flattenedPng.length <= passthroughBytes) {
			return {
				bytes: flattenedPng,
				mimeType: 'image/png',
				wasTransparent: true,
			}
		}
	}

	const encodeJpeg = (edge: number, q: number): Promise<Buffer> => {
		let pipeline = sharp(input)
		if (hasAlpha) pipeline = pipeline.flatten({ background })
		if (width > edge || height > edge) {
			pipeline = pipeline.resize({
				width: edge,
				height: edge,
				fit: 'inside',
				withoutEnlargement: true,
			})
		}
		return pipeline.jpeg({ quality: q, mozjpeg: true }).toBuffer()
	}

	const ladder: readonly [number, number][] = [
		[maxEdge, quality],
		[maxEdge, Math.min(quality, 75)],
		[maxEdge, Math.min(quality, 65)],
		[Math.min(maxEdge, 1280), 70],
		[Math.min(maxEdge, 1024), 65],
		[Math.min(maxEdge, 768), 60],
		[Math.min(maxEdge, 512), 55],
	]

	let encoded: Buffer | undefined
	let prevKey = ''
	for (const [edge, q] of ladder) {
		const key = `${edge}:${q}`
		if (key === prevKey) continue
		prevKey = key
		encoded = await encodeJpeg(edge, q)
		if (encoded.length <= maxBytes) break
	}

	const result = encoded as Buffer
	if (
		!needsResize &&
		!needsFlatten &&
		mime !== undefined &&
		input.length <= maxBytes &&
		result.length >= input.length
	) {
		return { bytes: input, mimeType: mime, wasTransparent: hasAlpha }
	}

	return { bytes: result, mimeType: 'image/jpeg', wasTransparent: hasAlpha }
}

/**
 * 传输层总兜底：扫描即将发往语言模型的完整上下文消息。
 * 当所有图片均在单图和总量预算内时零拷贝直接返回原 context；
 * 仅在存在超大单图或多轮/多图累计超预算时原地压缩超标图片（不修改调用方对象）。
 */
export async function compactContextImages<T extends Context>(
	context: T,
	options: {
		maxSingleRawBytes?: number
		maxTotalBase64Bytes?: number
	} = {},
): Promise<T> {
	const maxSingleRawBytes =
		options.maxSingleRawBytes ?? llmImageDefaults.maxBytes
	const maxTotalBase64Bytes =
		options.maxTotalBase64Bytes ?? llmImageDefaults.maxTotalBase64Bytes
	const maxSingleBase64Bytes = Math.ceil((maxSingleRawBytes * 4) / 3)

	let imageCount = 0
	let totalBase64Bytes = 0
	let anyOversized = false

	for (const message of context.messages) {
		if (!Array.isArray(message.content)) continue
		for (const part of message.content) {
			if (part.type !== 'image') continue
			imageCount += 1
			const len = part.data.length
			totalBase64Bytes += len
			if (len > maxSingleBase64Bytes) anyOversized = true
		}
	}

	if (
		imageCount === 0 ||
		(!anyOversized && totalBase64Bytes <= maxTotalBase64Bytes)
	) {
		return context
	}

	const perImageRawBudget =
		totalBase64Bytes > maxTotalBase64Bytes
			? Math.max(
					96 * 1024,
					Math.min(
						maxSingleRawBytes,
						Math.floor((maxTotalBase64Bytes * 3) / 4 / imageCount),
					),
				)
			: maxSingleRawBytes
	const perImageBase64Budget = Math.ceil((perImageRawBudget * 4) / 3)
	const perImageEdge =
		perImageRawBudget <= 256 * 1024
			? 1024
			: perImageRawBudget <= 512 * 1024
				? 1280
				: llmImageDefaults.maxEdge

	const compressPart = async (part: ImageContent): Promise<ImageContent> => {
		if (part.data.length <= perImageBase64Budget) return part
		try {
			const prepared = await prepareLlmImage(Buffer.from(part.data, 'base64'), {
				maxEdge: perImageEdge,
				maxBytes: perImageRawBudget,
				passthroughBytes: Math.min(
					llmImageDefaults.passthroughBytes,
					perImageRawBudget,
				),
			})
			return {
				type: 'image',
				mimeType: prepared.mimeType,
				data: prepared.bytes.toString('base64'),
			}
		} catch {
			return part
		}
	}

	let changed = false
	const messages = await Promise.all(
		context.messages.map(async (message) => {
			if (!Array.isArray(message.content)) return message
			let msgChanged = false
			const content = await Promise.all(
				message.content.map(async (part) => {
					if (part.type !== 'image') return part
					const next = await compressPart(part)
					if (next !== part) msgChanged = true
					return next
				}),
			)
			if (!msgChanged) return message
			changed = true
			return { ...message, content } as typeof message
		}),
	)

	return changed ? ({ ...context, messages } as T) : context
}
