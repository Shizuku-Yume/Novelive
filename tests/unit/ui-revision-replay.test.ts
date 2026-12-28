import { expect, it } from 'vitest'
import { readScene } from '../../packages/ui/src/features/script/document'
import { firstChange } from '../../packages/ui/src/features/script/revision'

function scene(sceneId: string, ...rows: string[]) {
	return readScene({
		sceneId,
		sourceIds: ['p0001'],
		nvs: ['scene 雨夜', 'source p0001', '', ...rows].join('\n'),
	})
}

const id = 'abcd1234'
const night = ': 夜色沉沉。 #0001'
const voice = 'alice: 你来了。 #0002'
const door = ': 门开了。 #0003'
const start = scene(id, night, voice, door)
const end = scene('abcd5678', ': 风停了。 #0004')

it.each([
	['alice: 是你。 #0002'],
	['@zoom 1.15 target left duration 0.4', voice],
	['@show alice/casual/smile left', voice],
	['@wait 0.4', voice],
])(
	'anchors %s at the first affected sentence, ahead of later changes',
	(...rows) => {
		expect(
			firstChange([start, end], [scene(id, night, ...rows, door)]),
		).toEqual({
			sceneId: id,
			sentenceId: '0002',
		})
	},
)

it('selects the next surviving line or the preceding line at a scene boundary', () => {
	expect(firstChange([start], [scene(id, night, door)])).toEqual({
		sceneId: id,
		sentenceId: '0003',
	})
	expect(firstChange([start, end], [scene(id, night, voice), end])).toEqual({
		sceneId: id,
		sentenceId: '0002',
	})
	expect(firstChange([start, end], [end])).toEqual({
		sceneId: end.sceneId,
		sentenceId: '0004',
	})
	expect(firstChange([start, end], [start])).toEqual({
		sceneId: id,
		sentenceId: '0003',
	})
})

it('skips unchanged text, scene metadata and non-playable targets', () => {
	expect(firstChange([start], [scene(id, night, voice, door)])).toBeUndefined()
	expect(firstChange([start], [{ ...start, title: '新场名' }])).toBeUndefined()
	expect(firstChange([start], [scene(id, '@wait 1')])).toBeUndefined()
	expect(firstChange([start], [])).toBeUndefined()
})
