import sharp from 'sharp'
import { describe, expect, test } from 'vitest'
import {
	checkImage,
	derivedFrameIssue,
	spriteFrameIssue,
} from '../../packages/creator/src/pipeline/art/check'

const target = { width: 200, height: 300 }
const checks = { transparent: true, variant: false }

function fillRect(
	data: Buffer,
	width: number,
	height: number,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	rgba: [number, number, number, number] = [180, 90, 70, 255],
) {
	const left = Math.max(0, x0)
	const top = Math.max(0, y0)
	const right = Math.min(width - 1, x1)
	const bottom = Math.min(height - 1, y1)
	for (let y = top; y <= bottom; y++) {
		for (let x = left; x <= right; x++) {
			const idx = (y * width + x) * 4
			data[idx] = rgba[0]
			data[idx + 1] = rgba[1]
			data[idx + 2] = rgba[2]
			data[idx + 3] = rgba[3]
		}
	}
}

async function makeSprite(
	paint: (data: Buffer, width: number, height: number) => void,
	width = target.width,
	height = target.height,
) {
	const data = Buffer.alloc(width * height * 4)
	paint(data, width, height)
	return sharp(data, { raw: { width, height, channels: 4 } })
		.png()
		.toBuffer()
}

function paintCenteredBody(data: Buffer, width: number, height: number) {
	fillRect(data, width, height, 60, 40, 139, height - 1)
}

describe('checkImage sprite framing tolerance', () => {
	test('fails empty transparent sprite with spriteFrameIssue', async () => {
		const empty = await makeSprite(() => {})
		expect(await checkImage(empty, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
	})

	test('passes centered sprite touching only bottom edge', async () => {
		const clean = await makeSprite(paintCenteredBody)
		expect(await checkImage(clean, target, checks)).toHaveProperty('png')
	})

	test('passes stray ahoge or hair tip pixels touching top edge', async () => {
		const topTip = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 2px wide ahoge tip (1.0% of 200px width) connected down to the head
			fillRect(data, width, height, 99, 0, 100, 39)
		})
		expect(await checkImage(topTip, target, checks)).toHaveProperty('png')
	})

	test('passes stray hair or ribbon tip pixels touching left or right edge', async () => {
		const leftTip = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 3px tall ribbon tip (1.0% of 300px height) touching left edge
			fillRect(data, width, height, 0, 120, 59, 122)
		})
		const rightTip = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			fillRect(data, width, height, 140, 120, width - 1, 122)
		})
		expect(await checkImage(leftTip, target, checks)).toHaveProperty('png')
		expect(await checkImage(rightTip, target, checks)).toHaveProperty('png')
	})

	test('ignores faint semi-transparent halo pixels along top and side edges', async () => {
		const halo = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// Alpha < 128 across wide stretches of top/left/right should not fail
			fillRect(data, width, height, 50, 0, 149, 0, [180, 90, 70, 80])
			fillRect(data, width, height, 0, 50, 0, 200, [180, 90, 70, 80])
			fillRect(
				data,
				width,
				height,
				width - 1,
				50,
				width - 1,
				200,
				[180, 90, 70, 80],
			)
		})
		expect(await checkImage(halo, target, checks)).toHaveProperty('png')
	})

	test('fails head cropped across top edge with spriteFrameIssue', async () => {
		const croppedHead = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 50px wide (25% of canvas width) head top cropped at y=0
			fillRect(data, width, height, 75, 0, 124, 39)
		})
		expect(await checkImage(croppedHead, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
	})

	test('fails shoulder or arm cut across left or right edge with spriteFrameIssue', async () => {
		const leftCut = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 60px tall (20% of canvas height) shoulder/arm cut at x=0
			fillRect(data, width, height, 0, 110, 59, 169)
		})
		const rightCut = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			fillRect(data, width, height, 140, 110, width - 1, 169)
		})
		expect(await checkImage(leftCut, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
		expect(await checkImage(rightCut, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
	})

	test('fails ponytail chunk cut at top or side edge with spriteFrameIssue', async () => {
		const ponytailTop = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 30px wide (15% of width) ponytail chunk cropped at top
			fillRect(data, width, height, 120, 0, 149, 49)
		})
		const ponytailSide = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			// 45px tall (15% of height) ponytail chunk cropped at right edge
			fillRect(data, width, height, 140, 70, width - 1, 114)
		})
		expect(await checkImage(ponytailTop, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
		expect(await checkImage(ponytailSide, target, checks)).toEqual({
			issue: spriteFrameIssue,
		})
	})

	test('enforces exact 1.2% edge-contact threshold on top, left, and right', async () => {
		const sized = { width: 1000, height: 1500 }
		const body = (data: Buffer, width: number, height: number) => {
			fillRect(data, width, height, 300, 100, 700, height - 1)
		}
		// Top: 12px = 1.20% passes; 13px = 1.30% fails
		const topPass = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 494, 0, 505, 99)
			},
			sized.width,
			sized.height,
		)
		const topFail = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 494, 0, 506, 99)
			},
			sized.width,
			sized.height,
		)
		expect(await checkImage(topPass, sized, checks)).toHaveProperty('png')
		expect(await checkImage(topFail, sized, checks)).toEqual({
			issue: spriteFrameIssue,
		})

		// Left: 18px = 1.20% passes; 19px = 1.27% fails
		const leftPass = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 0, 500, 299, 517)
			},
			sized.width,
			sized.height,
		)
		const leftFail = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 0, 500, 299, 518)
			},
			sized.width,
			sized.height,
		)
		expect(await checkImage(leftPass, sized, checks)).toHaveProperty('png')
		expect(await checkImage(leftFail, sized, checks)).toEqual({
			issue: spriteFrameIssue,
		})

		// Right: 18px = 1.20% passes; 19px = 1.27% fails
		const rightPass = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 701, 500, sized.width - 1, 517)
			},
			sized.width,
			sized.height,
		)
		const rightFail = await makeSprite(
			(data, width, height) => {
				body(data, width, height)
				fillRect(data, width, height, 701, 500, sized.width - 1, 518)
			},
			sized.width,
			sized.height,
		)
		expect(await checkImage(rightPass, sized, checks)).toHaveProperty('png')
		expect(await checkImage(rightFail, sized, checks)).toEqual({
			issue: spriteFrameIssue,
		})
	})

	test('preserves derivedFrameIssue bounds check on expression variants', async () => {
		const base = await makeSprite(paintCenteredBody)
		const shifted = await makeSprite((data, width, height) => {
			// Shift left edge by 10px (> 2% of 200px = 4px)
			fillRect(data, width, height, 50, 40, 139, height - 1)
		})
		expect(await checkImage(shifted, target, { ...checks, base })).toEqual({
			issue: derivedFrameIssue,
		})
		// A tolerated stray tip still participates in bounds for derivedFrameIssue
		const tipAtTop = await makeSprite((data, width, height) => {
			paintCenteredBody(data, width, height)
			fillRect(data, width, height, 99, 0, 100, 39)
		})
		expect(await checkImage(tipAtTop, target, { ...checks, base })).toEqual({
			issue: derivedFrameIssue,
		})
	})
})
