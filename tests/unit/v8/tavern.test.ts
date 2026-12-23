import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import type { World } from '../../../packages/creator/src/domain/tavern/book'
import { characterCard } from '../../../packages/creator/src/domain/tavern/card'
import { withTextChunks } from '../../../packages/creator/src/domain/tavern/png'

const alice = { id: 'alice', status: 'confirmed', name: '爱丽丝', aliases: [] }

it('化名说出的台词仍算本人，写进开场白和示例对话', () => {
	const world = {
		title: '雾港',
		bible: { character: [alice] },
		overview: '',
		entries: [],
		scenes: [
			{
				chapterId: 'ch0001',
				title: '初遇',
				lines: [
					{ narration: true, text: '雨停了。' },
					{ speaker: 'bob', narration: false, text: '你是谁？' },
					{
						speaker: 'alice',
						alias: '银发少女',
						narration: false,
						text: '路过的人。',
					},
				],
			},
		],
	} as unknown as World
	const { data } = characterCard(world, world.bible.character[0]).v3
	expect(data.first_mes).toBe(
		'雨停了。\n\nbob：「你是谁？」\n\n{{char}}：「路过的人。」',
	)
	expect(data.mes_example).toBe(
		'<START>\n{{user}}: 「你是谁？」\n{{char}}: 「路过的人。」',
	)
})

it('写入角色数据后仍是可打开的 PNG，数据可原样读回', async () => {
	const picture = await sharp({
		create: { width: 4, height: 4, channels: 4, background: '#fff' },
	})
		.png()
		.toBuffer()
	const png = withTextChunks(picture, { ccv3: { name: '爱丽丝' } })
	expect((await sharp(png).metadata()).width).toBe(4)
	const at = png.indexOf('tEXtccv3')
	const size = png.readUInt32BE(at - 4)
	const body = png.subarray(at, at + 4 + size)
	expect(png.readUInt32BE(at + 4 + size)).toBe(crc32(body))
	expect(
		JSON.parse(
			Buffer.from(body.subarray(9).toString('latin1'), 'base64').toString(),
		),
	).toEqual({ name: '爱丽丝' })
})
