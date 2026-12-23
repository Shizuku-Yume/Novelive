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
		base,
	})

it('表情以基准的轮廓为准：画外杂线清掉，稍微画小画偏放回原位，差太多退回', async () => {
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

	const alpha = async (image: Buffer) =>
		(await sharp(image).extractChannel('alpha').raw().toBuffer()).toString(
			'base64',
		)
	const person = await figure([60, 40, 80, 60], [30, 100, 140, 200])
	const shifted = await check(
		await figure([65, 48, 76, 57], [36, 105, 133, 195]),
		person,
	)
	if (!shifted.ok) throw new Error(shifted.issue)
	expect(await alpha(shifted.png)).toBe(await alpha(person))
	expect(await check(await figure([40, 100, 120, 200]), base)).toMatchObject({
		ok: false,
		issue: expect.stringContaining('对不上'),
	})
})
