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

test('review previews show the candidate and base on the same matte', async () => {
	const candidate = await portrait(255)
	const base = await portrait(128)
	const { images } = await preparePortraitReview(candidate, base)
	const previews = await Promise.all(
		images.map(({ data }) =>
			sharp(Buffer.from(data, 'base64')).raw().toBuffer(),
		),
	)
	expect(previews[0]).toEqual(Buffer.from([229, 229, 229, 10, 70, 30]))
	expect(previews[1].subarray(0, 3)).toEqual(Buffer.from([229, 229, 229]))
	expect(previews[1][3]).toBeGreaterThan(10)
})
