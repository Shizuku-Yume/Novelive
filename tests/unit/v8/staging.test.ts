import { parseScript, speakersOnStage } from '@novelive/format/script'
import { expect, it } from 'vitest'
import {
	revertedOutfits,
	stagingDoubts,
} from '../../../packages/creator/src/crew/tools/art/staging'

const scene = (body: string) =>
	parseScript(`scene 殿上\nsource p0001-p0002\n${body}\n`).scenes[0]

it('死人站在台上、说话的人没上台、忘了退场，各有提醒；正常同台不提醒', () => {
	const king = '@show king/robe/neutral center\n'
	const talk = 'elder as 老臣: 头在哪？\nelder as 老臣: 捞吧。\n'
	expect(stagingDoubts(scene(king + talk), new Set(['king']))).toEqual([
		{ doubt: 'mute', id: 'king' },
	])
	expect(
		stagingDoubts(scene(`${king}: 众人散去。`), new Set(['king']), new Set()),
	).toEqual([{ doubt: 'mute', id: 'king' }])
	expect(stagingDoubts(scene(talk + talk), new Set())).toEqual([
		{ doubt: 'unseen', id: 'elder' },
	])
	const pair = `@show elder/gown/worried left\n${talk}`
	expect(stagingDoubts(scene(pair), new Set(['king', 'elder']))).toEqual([
		{ doubt: 'idle', id: 'king' },
	])
	expect(
		stagingDoubts(
			scene(king + pair),
			new Set(['king', 'elder']),
			new Set(['king', 'elder']),
		),
	).toEqual([])
})

it('半途换地点清了场，之后没重新上台就开口的人要提醒从哪句起', () => {
	const asset = (id: string, type: 'character' | 'location') => ({
		id,
		type,
		path: id,
		status: 'drawn' as const,
		aliases: [],
	})
	const before = scene(
		'@bg tree/day\n@show elder/gown/neutral center\nelder: 走吧。',
	)
	const cleared = scene(
		`elder: 到了。 #aaaa\n@bg house/day\n${[1, 2, 3].map((n) => `elder: 第${n}句。 #000${n}`).join('\n')}`,
	)
	const present = speakersOnStage(
		[before, cleared],
		[
			asset('tree/day', 'location'),
			asset('house/day', 'location'),
			asset('elder/gown/neutral', 'character'),
		],
	)
	expect(
		stagingDoubts(cleared, new Set(['elder']), undefined, present),
	).toEqual([{ doubt: 'away', id: 'elder', at: '从 #0001 起有 3 句' }])
})

it('换过装的人下一场一开场又穿回旧衣服时提醒，场内换装和接着穿不提醒', () => {
	const wear = (outfit: string) =>
		scene(`@show guest/${outfit}/neutral left\nguest: 走吧。`)
	const undressed = scene(
		'@show guest/coat/neutral left\nguest: 脱了吧。\n@show guest/shirt/neutral left\nguest: 好了。',
	)
	expect(revertedOutfits([undressed, wear('coat')])).toEqual([
		{ doubt: 'reverted', id: 'guest', title: '殿上' },
	])
	expect(revertedOutfits([undressed, wear('shirt')])).toEqual([])
	expect(revertedOutfits([wear('coat'), undressed])).toEqual([])
})
