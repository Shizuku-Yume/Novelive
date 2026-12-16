import sharp from 'sharp'
import { expect, test } from 'vitest'
import { preparePortraitReview } from '../../../packages/creator/src/crew/workflow/steps/portrait-review'

async function portrait(opacity: number) {
	return sharp(Buffer.from([15, 45, 90, 0, 10, 70, 30, opacity]), {
		raw: { width: 2, height: 1, channels: 4 },
	})
		.webp({ lossless: true })
		.toBuffer()
}

test('review shows a consistent matte but measures alpha differences on the original WebPs', async () => {
	const candidate = await portrait(255)
	const base = await portrait(128)
	const { images, note } = await preparePortraitReview(candidate, base)
	expect(note).toContain('2×1，全透明像素 1/2')
	expect(note).toContain('透明度不同的像素数：1')
	const previews = await Promise.all(
		images.map(({ data }) =>
			sharp(Buffer.from(data, 'base64')).raw().toBuffer(),
		),
	)
	expect(previews[0]).toEqual(Buffer.from([229, 229, 229, 10, 70, 30]))
	expect(previews[1].subarray(0, 3)).toEqual(Buffer.from([229, 229, 229]))
	expect(previews[1][3]).toBeGreaterThan(10)
})

test('opaque source is reported as opaque, not certified by the preview matte', async () => {
	const opaque = await sharp(await portrait(255))
		.removeAlpha()
		.png()
		.toBuffer()
	const { note } = await preparePortraitReview(opaque)
	expect(note).toContain('无透明通道')
})
