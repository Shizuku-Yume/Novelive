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
		usable: false,
	})
	// 轮廓鼓出来一圈：先要求重画，次数用完还能用。
	expect(
		await check(
			await figure([60, 40, 80, 60], [30, 100, 140, 200], [170, 180, 28, 120]),
			person,
		),
	).toMatchObject({ ok: false, usable: true })
})

it('腿平切在半空的立绘落到底边；带脚的全身像原样保留', async () => {
	const bottomGap = async (...boxes: [number, number, number, number][]) => {
		const checked = await runDeterministicImageChecks(
			await figure(...boxes),
			size,
			{ transparent: true },
		)
		if (!checked.ok) throw new Error(checked.issue)
		const { info } = await sharp(checked.png).trim().toBuffer({
			resolveWithObject: true,
		})
		return size.height + (info.trimOffsetTop ?? 0) - info.height
	}
	expect(await bottomGap([60, 40, 80, 230])).toBe(0)
	expect(await bottomGap([60, 40, 80, 200], [90, 240, 20, 30])).toBe(30)
})

it('画上去的棋盘格要退回，刀剑反光那样的细纹不算', async () => {
	const board = async (cell: number) => {
		const data = Buffer.alloc(size.width * size.height * 4)
		for (let y = 0; y < size.height; y++)
			for (let x = 0; x < 120; x++) {
				const at = (y * size.width + x) * 4
				const light = (Math.floor(x / cell) + Math.floor(y / cell)) % 2
				data.fill(light ? 255 : 200, at, at + 3)
				data[at + 3] = 255
			}
		const input = await sharp(data, { raw: { ...size, channels: 4 } })
			.png()
			.toBuffer()
		const result = await runDeterministicImageChecks(input, size, {
			transparent: true,
		})
		return result.ok ? '' : result.issue
	}
	expect(await board(12)).toContain('棋盘格')
	expect(await board(4)).not.toContain('棋盘格')
})
