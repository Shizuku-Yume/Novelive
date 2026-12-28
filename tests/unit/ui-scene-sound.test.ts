import { expect, it } from 'vitest'
import {
	content,
	cut,
	encode,
	inserted,
	joinLines,
	readScene,
	setSceneAudio,
} from '../../packages/ui/src/features/script/document'

const raw = {
	sceneId: '12345678',
	sourceIds: ['p0001', 'p0002'],
	nvs: [
		'scene 夜',
		'source p0001-p0002',
		'',
		'@bg room/night',
		'  @sound rain',
		'@show traveler/coat/calm center',
		'@music drift',
		': 窗外有雨。 #0001',
		': 门边有灯。 #0002',
		'',
	].join('\r\n'),
}

it.each(['\n', '\r', '\r\n'])(
	'changes just the sound token before a %j separator in a mixed scene',
	(separator) => {
		const nvs = `scene Night\r\nsource p0001\r\n  @sound  rain  ${separator}: A #a001\r\n: B #a002\n`
		const scene = readScene({ ...raw, sourceIds: ['p0001'], nvs })
		expect(scene.lines.map((line) => line.id)).toEqual(['a001', 'a002'])
		const changed = setSceneAudio(scene, 'sound', 'wind')
		expect(encode(changed).nvs).toBe(nvs.replace('rain', 'wind'))
		const withMusic = setSceneAudio(changed, 'music', 'drift')
		expect(encode(withMusic).nvs).toBe(
			nvs.replace('rain', 'wind').replace(': A', `@music drift${separator}: A`),
		)
	},
)
it('keeps the blank line between a new music cue and the dialogue', () => {
	const nvs = 'scene Night\rsource p0001\n@sound rain\n\n: A #a001\n'
	const scene = readScene({ ...raw, sourceIds: ['p0001'], nvs })
	expect(encode(setSceneAudio(scene, 'music', 'drift')).nvs).toBe(
		nvs.replace('@sound rain', '@sound rain\n@music drift'),
	)
})

it('preserves interleaved opening cues without attaching sound to the first sentence', () => {
	const scene = readScene(raw)
	expect(encode(scene)).toEqual(raw)
	const [first, second] = scene.lines
	const extra = inserted(scene.lines, '', '天黑了。')
	for (const lines of [[second], [second, first], [extra, first, second]]) {
		const result = encode({ ...scene, lines }).nvs
		expect(result).toContain('  @sound rain\r\n@music drift\r\n: ')
		expect(result.indexOf('@music')).toBeLessThan(result.indexOf(': '))
	}
	const moved = encode({ ...scene, audio: undefined, lines: [first] }).nvs
	expect(moved).toContain('@bg room/night\r\n@show traveler/coat/calm center')
	expect(moved).not.toMatch(/@sound|@music/)
})

it('keeps only the first opening across split and join and saves an audio-only draft', () => {
	const scene = readScene(raw)
	const [left, right] = cut(scene, 1, '灯')
	expect(encode(left).nvs).toContain('@music drift')
	expect(encode(right).nvs).not.toMatch(/@sound|@music/)
	const next = readScene({
		...encode(right),
		nvs: encode(right).nvs.replace(
			': 门',
			'@sound wind\r\n@music none\r\n: 门',
		),
	})
	const joined = {
		...left,
		lines: joinLines(left.lines, next.lines),
		suffix: next.suffix,
	}
	const result = encode(joined).nvs
	expect(result).toContain('灯。 #0002')
	expect(result.match(/@(sound|music) \w+/g)).toEqual([
		'@sound rain',
		'@music drift',
	])
	const changed = readScene({
		...raw,
		nvs: raw.nvs.replace('@music drift', '@music none'),
	})
	expect(content([scene], [changed])).toEqual({ scenes: [encode(changed)] })
})
