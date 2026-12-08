import type { Context } from '@earendil-works/pi-ai'
import sharp from 'sharp'
import { describe, expect, test } from 'vitest'
import {
	compactContextImages,
	llmImageDefaults,
	prepareLlmImage,
} from '../../packages/creator/src/models/text/vision-image'

async function noisyPng(width: number, height: number, alpha = false) {
	const channels = alpha ? 4 : 3
	const raw = Buffer.alloc(width * height * channels)
	for (let p = 0; p < width * height; p += 1) {
		const x = p % width
		const y = (p / width) | 0
		const i = p * channels
		raw[i] = (x * 7 + y * 3 + ((x ^ y) & 63)) & 255
		raw[i + 1] = (x * 3 + y * 11 + ((x * y) & 31)) & 255
		raw[i + 2] = (x * 5 + y * 5 + ((x + y) & 127)) & 255
		if (alpha) raw[i + 3] = x < width / 4 ? 0 : 255
	}
	return sharp(raw, { raw: { width, height, channels } }).png().toBuffer()
}

describe('prepareLlmImage', () => {
	test('passes through small opaque images unchanged and derives MIME from header', async () => {
		const small = await sharp({
			create: { width: 120, height: 80, channels: 3, background: '#336699' },
		})
			.png()
			.toBuffer()
		const prepared = await prepareLlmImage(small)
		expect(prepared.mimeType).toBe('image/png')
		expect(prepared.wasTransparent).toBe(false)
		expect(prepared.bytes.equals(small)).toBe(true)
	})

	test('resizes oversized high-res PNGs to <=1536px JPEG well under 1 MiB', async () => {
		const huge = await noisyPng(3200, 2400, false)
		expect(huge.length).toBeGreaterThan(1024 * 1024)

		const prepared = await prepareLlmImage(huge)
		expect(prepared.mimeType).toBe('image/jpeg')
		expect(prepared.wasTransparent).toBe(false)
		expect(prepared.bytes.length).toBeLessThanOrEqual(llmImageDefaults.maxBytes)

		const meta = await sharp(prepared.bytes).metadata()
		expect(meta.format).toBe('jpeg')
		expect(meta.width).toBe(1536)
		expect(meta.height).toBe(1152)
	})

	test('flattens large transparent sprites onto requested background and encodes compact JPEG', async () => {
		const sprite = await noisyPng(1024, 1536, true)
		expect(sprite.length).toBeGreaterThan(512 * 1024)

		const prepared = await prepareLlmImage(sprite, { background: '#e5e5e5' })
		expect(prepared.mimeType).toBe('image/jpeg')
		expect(prepared.wasTransparent).toBe(true)
		expect(prepared.bytes.length).toBeLessThanOrEqual(llmImageDefaults.maxBytes)

		const { data, info } = await sharp(prepared.bytes)
			.raw()
			.toBuffer({ resolveWithObject: true })
		expect(info.channels).toBe(3)
		// Top-left region was fully transparent -> flattened onto #e5e5e5 (229,229,229)
		expect(Math.abs(data[0] - 229)).toBeLessThanOrEqual(3)
		expect(Math.abs(data[1] - 229)).toBeLessThanOrEqual(3)
		expect(Math.abs(data[2] - 229)).toBeLessThanOrEqual(3)
	})

	test('steps down quality/edge when tight maxBytes budget is requested', async () => {
		const big = await noisyPng(2000, 2000, false)
		const budget = 180 * 1024
		const prepared = await prepareLlmImage(big, { maxBytes: budget })
		expect(prepared.mimeType).toBe('image/jpeg')
		expect(prepared.bytes.length).toBeLessThanOrEqual(budget)
	})
})

describe('compactContextImages', () => {
	test('returns original context untouched when images are already within budget', async () => {
		const small = await sharp({
			create: { width: 64, height: 64, channels: 3, background: '#112233' },
		})
			.png()
			.toBuffer()
		const context: Context = {
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'check' },
						{
							type: 'image',
							mimeType: 'image/png',
							data: small.toString('base64'),
						},
					],
					timestamp: 0,
				},
			],
		}
		const compacted = await compactContextImages(context)
		expect(compacted).toBe(context)
	})

	test('compresses oversized single and multi-image contexts without mutating input', async () => {
		const huge = await noisyPng(2400, 1800, false)
		const hugeB64 = huge.toString('base64')
		const context: Context = {
			messages: [
				{
					role: 'user',
					content: [
						{ type: 'text', text: 'compare' },
						{ type: 'image', mimeType: 'image/png', data: hugeB64 },
						{ type: 'image', mimeType: 'image/png', data: hugeB64 },
					],
					timestamp: 0,
				},
			],
		}
		const compacted = await compactContextImages(context, {
			maxTotalBase64Bytes: 800 * 1024,
		})
		expect(compacted).not.toBe(context)
		// Original context stays untouched
		const origParts = context.messages[0].content
		expect(
			Array.isArray(origParts) &&
				origParts[1].type === 'image' &&
				origParts[1].data,
		).toBe(hugeB64)

		const nextParts = compacted.messages[0].content
		expect(Array.isArray(nextParts)).toBe(true)
		if (!Array.isArray(nextParts)) return
		let total = 0
		for (const part of nextParts) {
			if (part.type !== 'image') continue
			expect(part.mimeType).toBe('image/jpeg')
			total += part.data.length
		}
		expect(total).toBeLessThanOrEqual(900 * 1024)
		expect(total).toBeLessThan(hugeB64.length)
	})
})
