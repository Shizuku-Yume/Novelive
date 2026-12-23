import type { CompiledAction } from '@novelive/format/script'
import { type Container, type Sprite, Texture } from 'pixi.js'
import { expect, it } from 'vitest'
import type { AssetWindow } from './assets'
import { figure, PixiStage } from './renderer'
import { direct, emptyStage } from './state'

const action = (
	name: CompiledAction['name'],
	args: CompiledAction['args'],
	id?: string,
): CompiledAction => ({
	type: 'action',
	name,
	args,
	assets: id ? [{ id }] : [],
	line: 1,
	col: 1,
})
const statures: Record<string, number> = { spirit: 0.2, giant: 1.4, adult: 1 }
const assets = {
	get: () => Texture.EMPTY,
	stature: (id: string) => statures[id.split('/')[0]],
} as unknown as AssetWindow
const internals = (stage: PixiStage) =>
	stage as unknown as {
		pictures: Container
		world: Container
		tick(seconds: number): void
	}

function createStage() {
	const stage = new PixiStage()
	const { world, pictures } = internals(stage)
	world.addChild(pictures)
	return stage
}

it('composites incoming dissolves above the opaque outgoing background', async () => {
	const stage = createStage()
	const first = direct(
		emptyStage(),
		action('bg', { transition: 'none' }, 'first'),
	)
	await stage.commit(first, assets, [], true)
	const previous = internals(stage).pictures
	const change = action('bg', { transition: 'dissolve', duration: 1 }, 'second')
	const finished = stage.commit(direct(first, change), assets, [change])
	const { world, pictures } = internals(stage)
	expect(world.getChildIndex(pictures)).toBeGreaterThan(
		world.getChildIndex(previous),
	)
	internals(stage).tick(0.5)
	expect(pictures.alpha).toBe(0.5)
	stage.complete()
	await finished
})

it('crossfades only the changed portrait while leaving background and other portraits opaque', async () => {
	const stage = createStage()
	const first = direct(
		direct(emptyStage(), action('bg', { transition: 'none' }, 'room')),
		action('show', { slot: 'center' }, 'hero/coat/calm'),
	)
	await stage.commit(first, assets, [], true)
	const change = action('face', { duration: 1 }, 'hero/coat/smile')
	const finished = stage.commit(direct(first, change), assets, [change])
	internals(stage).tick(0.5)
	const { pictures } = internals(stage)
	expect(pictures.alpha).toBe(1)
	expect(pictures.children[0].alpha).toBe(1)
	expect(
		(pictures.children[1] as Container).children.map((child) => child.alpha),
	).toEqual([0.5, 0.5])
	stage.complete()
	await finished
})

it('keeps both expressions together throughout concurrent face and move animations', async () => {
	const stage = createStage()
	const first = direct(
		emptyStage(),
		action('show', { slot: 'center' }, 'hero/coat/calm'),
	)
	await stage.commit(first, assets, [], true)
	const face = action('face', { duration: 0.4 }, 'hero/coat/smile')
	const move = action('move', {
		slot: 'center',
		target: 'left',
		duration: 1,
		easing: 'linear',
	})
	const finished = stage.commit(direct(direct(first, face), move), assets, [
		face,
		move,
	])
	const portrait = internals(stage).pictures.children[0] as Container
	expect(portrait.x).toBe(480)
	internals(stage).tick(0.2)
	expect(portrait.x).toBe(432)
	expect(
		portrait.children.map((child) => [child.x, child.y, child.alpha]),
	).toEqual([
		[0, 0, 0.5],
		[0, 0, 0.5],
	])
	stage.complete()
	await finished
	expect(portrait.x).toBe(240)
	expect(portrait.children).toHaveLength(1)
})

it('finishes concurrent shake and zoom at the focused camera position', async () => {
	const stage = createStage()
	await stage.commit(emptyStage(), assets, [], true)
	const zoom = action('zoom', { scale: 1.5, target: 'left', duration: 0.2 })
	const shake = action('shake', { strength: 1, duration: 0.4 })
	const finished = stage.commit(
		direct(direct(emptyStage(), zoom), shake),
		assets,
		[zoom, shake],
	)
	internals(stage).tick(0.4)
	await finished
	expect(internals(stage).world.scale.x).toBe(1.5)
	expect(internals(stage).world.x).toBe(-120)
})

it('replaces sprite textures in place when commit is called with new Texture instances for the same asset ids', async () => {
	const stage = createStage()
	const v1 = new Texture()
	const v2 = new Texture()
	let current = v1
	const dynamicAssets = {
		get: () => current,
		stature: () => undefined,
	} as unknown as AssetWindow
	const state = direct(
		direct(emptyStage(), action('bg', { transition: 'none' }, 'room')),
		action('show', { slot: 'center' }, 'hero/coat/calm'),
	)
	await stage.commit(state, dynamicAssets, [], true)
	const firstBg = internals(stage).pictures.children[0] as Sprite
	const firstPortrait = (internals(stage).pictures.children[1] as Container)
		.children[0] as Sprite
	expect(firstBg.texture).toBe(v1)
	expect(firstPortrait.texture).toBe(v1)
	current = v2
	await stage.commit(state, dynamicAssets, [], true)
	const nextBg = internals(stage).pictures.children[0] as Sprite
	const nextPortrait = (internals(stage).pictures.children[1] as Container)
		.children[0] as Sprite
	expect(nextBg.texture).toBe(v2)
	expect(nextPortrait.texture).toBe(v2)
})

it('sizes sprites by stature: giants fill the frame, tiny characters float above the text', async () => {
	const stage = createStage()
	let state = direct(
		emptyStage(),
		action('show', { slot: 'left' }, 'giant/rags/calm'),
	)
	state = direct(state, action('show', { slot: 'center' }, 'adult/coat/calm'))
	state = direct(state, action('show', { slot: 'right' }, 'spirit/none/calm'))
	await stage.commit(state, assets, [], true)
	const [giant, adult, spirit] = internals(stage).pictures.children.map(
		(slot) => (slot as Container).children[0] as Sprite,
	)
	expect(giant.scale.y).toBeGreaterThan(adult.scale.y)
	expect(spirit.scale.y).toBeLessThan(adult.scale.y / 1.8)
	expect(spirit.y).toBeLessThan(0)
	expect(adult.y).toBeCloseTo(0)
	expect(figure(undefined)).toEqual({ scale: 1, lift: 0 })
})
