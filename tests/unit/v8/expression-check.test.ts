import sharp from 'sharp'
import { expect, it } from 'vitest'
import { runDeterministicImageChecks } from '../../../packages/creator/src/crew/tools/art/technical-check'

const size = { width: 200, height: 300 }
const figure = (...boxes: [number, number, number, number][]) =>
	sharp({ create: { ...size, channels: 4, background: '#00000000' } })
		.composite(
			boxes.map(([left, top, width, height]) => ({
				left,
				top,
				input: {
					create: { width, height, channels: 4, background: '#598db7' },
				},
			})),
		)
		.png()
		.toBuffer()
const check = async (input: Buffer, base: Buffer) =>
	runDeterministicImageChecks(input, size, {
		transparent: true,
		variant: false,
		base,
	})

it('表情只和基准比对齐：基准顶到两侧时照画算合格，画外杂线清掉，画小了退回', async () => {
	const base = await figure([0, 60, 200, 240])
	const lined = await check(
		await figure([0, 60, 200, 240], [0, 0, 2, 50]),
		base,
	)
	expect(lined.ok).toBe(true)
	if (!lined.png) throw new Error('missing image')
	const { data } = await sharp(lined.png)
		.raw()
		.toBuffer({ resolveWithObject: true })
	expect(data[3]).toBe(0)
	expect(await check(await figure([40, 100, 120, 200]), base)).toMatchObject({
		ok: false,
		issue: expect.stringContaining('对不齐'),
	})
})
