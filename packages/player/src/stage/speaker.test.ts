import { direct, emptyStage, toPlaybackBeats } from '@novelive/format/playback'
import { type CompiledAction, compileScript } from '@novelive/format/script'
import { Container, Sprite, Texture } from 'pixi.js'
import { afterEach, expect, it, vi } from 'vitest'
import type { StageState } from '../contract/stage'
import { SpeakerPresence } from './speaker'

const compiled = compileScript(
	`scene 雨声
source p0001

@show north/coat/calm left
@show south/coat/calm right
north as south: 现在？ #a3f9
south: 对。 #b41c
@show guest/coat/calm center
south: 等等。 #ca81
voice as north: 门外有人。 #d5be
north (inner): 真的？ #e6e1
: 雨停了。 #f00a
@hide guest
@hide north
south: 走吧。 #fd10`,
	{
		paragraphIds: ['p0001'],
		sceneIds: ['abc12345'],
		speakers: ['north', 'south', 'guest', 'voice'],
		assets: ['north', 'south', 'guest'].map((id) => ({
			id: `${id}/coat/calm`,
			type: 'character',
			path: `${id}.png`,
			status: 'drawn',
			aliases: [],
		})),
	},
)
if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
let state = emptyStage()
const [north, south, trio, voice, inner, narration, solo] = toPlaybackBeats(
	'ch0001',
	compiled.scenes,
	{},
).map(({ actions, cue }) => {
	state = actions.reduce(direct, state)
	return { ...state, text: cue.kind === 'text' ? cue.text : null }
})

const texture = new Texture()
function portraits(state: StageState, tint = 0xffffff) {
	const layers = new Map<string, Container>()
	for (const item of Object.values(state.sprites)) {
		const actor = new Container()
		actor.tint = tint
		actor.addChild(new Sprite(texture))
		layers.set(item.assetId.split('/')[0], actor)
	}
	return layers
}

afterEach(() => vi.unstubAllGlobals())

it('dims only listeners, even when the displayed alias names another actor', () => {
	const speaker = new SpeakerPresence()
	const first = portraits(north)
	speaker.commit(north, [], first, true)
	expect(first.get('north')?.tint).toBe(0xffffff)
	expect(first.get('south')?.tint).toBe(0xdedede)
	const next = portraits(trio)
	speaker.commit(trio, [], next, true)
	expect(next.get('north')?.tint).toBe(0xdedede)
	expect(next.get('south')?.tint).toBe(0xffffff)
	expect(next.get('guest')?.tint).toBe(0xdedede)
})

it('clears the cue on quiet, hidden, overlapping or manually focused beats', () => {
	const speaker = new SpeakerPresence()
	const camera = north.camera
	const overlap = structuredClone(north)
	if (overlap.sprites.left) overlap.sprites.left.transform.x = 720
	for (const quiet of [
		voice,
		inner,
		narration,
		solo,
		overlap,
		{ ...north, text: null },
		{ ...north, cg: 'cg-street' },
		{ ...north, foreground: 'glass' },
		{ ...north, camera: { ...camera, motion: 'sway' as const } },
		{
			...north,
			camera: { ...camera, zoom: { scale: 1.1, target: 'right' as const } },
		},
	]) {
		speaker.commit(north, [], portraits(north), true)
		const layers = portraits(quiet, 0xe0d0ff)
		speaker.commit(quiet, [], layers, false)
		speaker.tick(1)
		for (const actor of layers.values()) expect(actor.tint).toBe(0xe0d0ff)
	}
})

it('leaves the camera reset beat alone even when the final focus is neutral', () => {
	const reset: CompiledAction = {
		type: 'action',
		name: 'camera',
		args: { motion: 'reset' },
		assets: [],
		line: 1,
		col: 1,
	}
	const layers = portraits(north)
	new SpeakerPresence().commit(north, [reset], layers, true)
	expect(layers.get('south')?.tint).toBe(0xffffff)
})

it('does not use an outgoing expression as evidence of a visible speaker', () => {
	const layers = portraits(north)
	layers.get('north')?.addChild(new Sprite(Texture.EMPTY))
	new SpeakerPresence().commit(north, [], layers, true)
	expect(layers.get('south')?.tint).toBe(0xffffff)
})

it('reverses rapid switches from the current level without compounding light', () => {
	const speaker = new SpeakerPresence()
	speaker.commit(north, [], portraits(north), true)
	const second = portraits(south, 0x80c0ff)
	speaker.commit(south, [], second, false)
	speaker.tick(0.055)
	const partial = second.get('north')?.tint
	expect(partial).toBeGreaterThan(0x6fa7de)
	expect(partial).toBeLessThan(0x80c0ff)
	const third = portraits(north, 0x80c0ff)
	speaker.commit(north, [], third, false)
	expect(third.get('north')?.tint).toBe(partial)
	speaker.tick(0.055)
	expect(third.get('north')?.tint).toBe(0x80c0ff)
	expect(third.get('south')?.tint).toBe(0x6fa7de)
	const changedLight = portraits(north, 0xffc080)
	speaker.commit(north, [], changedLight, false)
	expect(changedLight.get('south')?.tint).toBe(0xdea76f)
})

it('restarts with fresh levels after a jump and snaps under reduced motion', () => {
	const speaker = new SpeakerPresence()
	speaker.commit(north, [], portraits(north), true)
	speaker.reset()
	const afterJump = portraits(south)
	speaker.commit(south, [], afterJump, false)
	expect(afterJump.get('south')?.tint).toBe(0xffffff)
	vi.stubGlobal('matchMedia', () => ({ matches: true }))
	const reduced = portraits(south)
	speaker.commit(south, [], reduced, false)
	expect(reduced.get('north')?.tint).toBe(0xdedede)
	expect(reduced.get('south')?.tint).toBe(0xffffff)
})
