import sharp from 'sharp'
import { expect, test } from 'vitest'
import {
	deriveAccentFromImage,
	deriveAccentFromPixels,
} from '../../packages/creator/src/models/image'

function solidPixels(
	width: number,
	height: number,
	rgba: [number, number, number, number],
) {
	const buffer = new Uint8Array(width * height * 4)
	for (let i = 0; i < width * height; i++) {
		buffer[i * 4] = rgba[0]
		buffer[i * 4 + 1] = rgba[1]
		buffer[i * 4 + 2] = rgba[2]
		buffer[i * 4 + 3] = rgba[3]
	}
	return buffer
}

async function createSolidWebp(r: number, g: number, b: number) {
	return sharp({
		create: {
			width: 32,
			height: 32,
			channels: 3,
			background: { r, g, b },
		},
	})
		.webp()
		.toBuffer()
}

function hexToRgb(hex: string): [number, number, number] {
	const clean = hex.slice(1)
	return [
		Number.parseInt(clean.slice(0, 2), 16),
		Number.parseInt(clean.slice(2, 4), 16),
		Number.parseInt(clean.slice(4, 6), 16),
	]
}

test('deriveAccentFromPixels is pure, deterministic, prefers dominant saturated hue and clamps lightness/saturation', () => {
	// 80% neutral gray + 20% vivid crimson -> crimson accent wins over gray background
	const width = 10
	const height = 10
	const pixels = solidPixels(width, height, [215, 215, 215, 255])
	for (let i = 0; i < 20; i++) {
		pixels[i * 4] = 210
		pixels[i * 4 + 1] = 35
		pixels[i * 4 + 2] = 55
		pixels[i * 4 + 3] = 255
	}
	const first = deriveAccentFromPixels(pixels, width, height)
	const second = deriveAccentFromPixels(pixels, width, height)
	expect(first).toBe(second)
	expect(first).toMatch(/^#[0-9a-f]{6}$/)
	const [r, g, b] = hexToRgb(first)
	expect(r).toBeGreaterThan(g)
	expect(r).toBeGreaterThan(b)

	// Extreme neon/pastel pixels are clamped into a usable accent lightness range
	const pastel = solidPixels(4, 4, [250, 220, 230, 255])
	const pastelAccent = deriveAccentFromPixels(pastel, 4, 4)
	const [pr, pg, pb] = hexToRgb(pastelAccent)
	expect(Math.max(pr, pg, pb)).toBeLessThan(230)
	expect(pr).toBeGreaterThan(pg)

	// Pure grayscale and fully transparent buffers return valid deterministic hex
	expect(
		deriveAccentFromPixels(solidPixels(4, 4, [128, 128, 128, 255]), 4, 4),
	).toMatch(/^#[0-9a-f]{6}$/)
	expect(deriveAccentFromPixels(solidPixels(4, 4, [0, 0, 0, 0]), 4, 4)).toMatch(
		/^#[0-9a-f]{6}$/,
	)
})

test('deriveAccentFromImage downsamples WebP bytes deterministically', async () => {
	const blueWebp = await createSolidWebp(30, 95, 215)
	const a = await deriveAccentFromImage(blueWebp)
	const b = await deriveAccentFromImage(blueWebp)
	expect(a).toBe(b)
	expect(a).toMatch(/^#[0-9a-f]{6}$/)
	const [r, g, bl] = hexToRgb(a)
	expect(bl).toBeGreaterThan(g)
	expect(bl).toBeGreaterThan(r)
})
