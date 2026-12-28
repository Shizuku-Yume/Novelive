import { direct, emptyStage } from '@novelive/format/playback'
import type { CompiledAction } from '@novelive/format/script'
import {
	type Container,
	DOMAdapter,
	type ICanvas,
	type Sprite,
	Texture,
	TextureSource,
} from 'pixi.js'
import { afterEach, expect, it, vi } from 'vitest'
import { AssetWindow } from './assets'
import { mountStage } from './index'
import { figure, PixiStage } from './renderer'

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
const drawn = new Texture()
const assets = {
	get: () => drawn,
	stature: (id: string) => statures[id.split('/')[0]],
} as unknown as AssetWindow
const internals = (stage: PixiStage) =>
	stage as unknown as {
		pictures: Container
		world: Container
		tick(seconds: number): void
	}

function recordComposite(stage: PixiStage) {
	const render = vi.fn<({ container }: { container: Container }) => void>()
	Object.defineProperty(stage.app, 'renderer', { value: { render } })
	return () => render.mock.lastCall?.[0].container.children
}

function createStage() {
	const stage = new PixiStage()
	const { world, pictures } = internals(stage)
	world.addChild(pictures)
	return stage
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

it('keeps interactive story portraits unlit without reading the background', async () => {
	const mounted = vi
		.spyOn(PixiStage.prototype, 'mount')
		.mockImplementation(async function (this: PixiStage) {
			const { world, pictures } = internals(this)
			world.addChild(pictures)
			vi.spyOn(this.app, 'destroy').mockImplementation(() => {})
		})
	const room = new Texture({
		source: new TextureSource({
			resource: new Uint8ClampedArray(4),
			width: 32,
			height: 18,
		}),
	})
	vi.spyOn(AssetWindow.prototype, 'sync').mockResolvedValue(undefined)
	vi.spyOn(AssetWindow.prototype, 'get').mockImplementation((id) =>
		id === 'room' ? room : drawn,
	)
	const sample = vi.spyOn(DOMAdapter.get(), 'createCanvas')
	const story = await mountStage(
		{} as HTMLElement,
		{ resolveAsset: (id) => id },
		undefined,
		vi.fn(),
	)
	const state = [
		action('bg', { transition: 'none' }, 'room'),
		action('show', { slot: 'left' }, 'hero/coat/calm'),
		action('show', { slot: 'right' }, 'guest/coat/calm'),
	].reduce(direct, emptyStage())
	state.text = { kind: 'dialogue', speaker: 'hero', content: [] }
	await story.setState(state)
	const [, hero, guest] = internals(mounted.mock.contexts[0] as PixiStage)
		.pictures.children
	expect([hero.tint, guest.tint]).toEqual([0xffffff, 0xffffff])
	expect(sample).not.toHaveBeenCalled()
	await story.destroy()
})

it('repaints the stationary beat from the original tone without sampling while disabled', async () => {
	const stage = createStage()
	const sample = vi.fn(() => ({
		data: new Uint8ClampedArray([20, 40, 100, 255]),
	}))
	vi.spyOn(DOMAdapter.get(), 'createCanvas').mockReturnValue({
		getContext: () => ({ drawImage() {}, getImageData: sample }),
	} as unknown as ICanvas)
	const room = new Texture({
		source: new TextureSource({
			resource: new Uint8ClampedArray(4),
			width: 32,
			height: 18,
		}),
	})
	const actor = new Texture()
	const window = {
		get: (id: string) => (id === 'room' ? room : actor),
		stature: () => undefined,
	} as unknown as AssetWindow
	const state = [
		action('bg', { transition: 'none' }, 'room'),
		action('show', { slot: 'left' }, 'hero/coat/calm'),
		action('show', { slot: 'right' }, 'guest/coat/calm'),
	].reduce(direct, emptyStage())
	state.text = { kind: 'dialogue', speaker: 'hero', content: [] }
	stage.characterLighting = false
	await stage.commit(state, window, [], true)
	const [bg, hero, guest] = internals(stage).pictures.children
	expect(sample).not.toHaveBeenCalled()
	expect([hero.tint, guest.tint]).toEqual([0xffffff, 0xffffff])
	stage.characterLighting = true
	const lit = [hero.tint, guest.tint]
	expect(bg.tint).toBe(0xffffff)
	expect(guest.tint).toBeLessThan(hero.tint)
	for (const shift of [16, 8, 0])
		expect((guest.tint >> shift) & 255).toBeGreaterThanOrEqual(209)
	expect(hero.tint).toBeLessThan(0xffffff)
	stage.characterLighting = false
	internals(stage).tick(1)
	expect([hero.tint, guest.tint]).toEqual([0xffffff, 0xffffff])
	stage.characterLighting = true
	expect([hero.tint, guest.tint]).toEqual(lit)
	expect(sample).toHaveBeenCalledOnce()
	state.text.speaker = 'guest'
	await stage.commit(state, window)
	internals(stage).tick(0.22)
	const [, left, right] = internals(stage).pictures.children
	expect([left.tint, right.tint]).toEqual([lit[1], lit[0]])
	await stage.commit(state, window, [], true, [action('shake', {})])
	stage.characterLighting = false
	stage.characterLighting = true
	expect(
		internals(stage)
			.pictures.children.slice(1)
			.map((p) => p.tint),
	).toEqual([lit[0], lit[0]])

	for (const text of [
		{ kind: 'narration', content: [] },
		{ kind: 'dialogue', speaker: 'offstage', content: [] },
	] as const) {
		await stage.commit({ ...state, text: { ...text, content: [] } }, window)
		internals(stage).tick(1)
		expect(
			internals(stage)
				.pictures.children.slice(1)
				.map((p) => p.tint),
		).toEqual([0xffffff, 0xffffff])
	}
	delete state.sprites.left
	await stage.commit(state, window)
	expect(internals(stage).pictures.children[1].tint).toBe(0xffffff)
})

it.each(['calm', 'smile'])(
	'skips the dissolve when %s is missing and lights only a visible speaker',
	async (missing) => {
		const stage = createStage()
		const pair = recordComposite(stage)
		const portraits = {
			get: (id: string) =>
				id === `hero/coat/${missing}` ? Texture.EMPTY : drawn,
			stature: () => undefined,
		} as unknown as AssetWindow
		const first = [
			action('show', { slot: 'left' }, 'hero/coat/calm'),
			action('show', { slot: 'right' }, 'guest/coat/calm'),
		].reduce(direct, emptyStage())
		first.text = { kind: 'dialogue', speaker: 'hero', content: [] }
		await stage.commit(first, portraits, [], true)
		const face = action('face', { duration: 0.4 }, 'hero/coat/smile')
		const changing = stage.commit(direct(first, face), portraits, [face])
		internals(stage).tick(0.5)
		await changing
		const [hero, guest] = internals(stage).pictures.children
		expect(pair()).toBeUndefined()
		expect((hero.children[0] as Sprite).texture).toBe(
			portraits.get('hero/coat/smile'),
		)
		expect(guest.tint).toBe(missing === 'smile' ? 0xffffff : 0xdedede)
	},
)

function portraitCanvas() {
	return vi.spyOn(DOMAdapter.get(), 'createCanvas').mockImplementation(
		(width, height) =>
			({
				width,
				height,
				getContext: () => ({
					drawImage() {},
					createLinearGradient: () => ({ addColorStop() {} }),
					fillRect() {},
				}),
			}) as unknown as ICanvas,
	)
}

it('does not dissolve a concealed former occupant into a replacement’s first expression', async () => {
	portraitCanvas()
	const stage = createStage()
	const pair = recordComposite(stage)
	const guest = new Texture()
	const hero = new Texture()
	const window = {
		get: (id: string) => (id.startsWith('guest/') ? guest : hero),
		stature: () => undefined,
	} as unknown as AssetWindow
	const initial = [
		action('show', { slot: 'center' }, 'guest/coat/calm'),
		action('shadow', { target: 'guest', mode: 'on' }),
	].reduce(direct, emptyStage())
	await stage.commit(initial, window, [], true)
	const replacement = [
		action('show', { slot: 'center', transition: 'none' }, 'hero/coat/calm'),
		action('face', { duration: 0.4 }, 'hero/coat/smile'),
	]
	const finish = stage.commit(
		replacement.reduce(direct, initial),
		window,
		replacement,
	)
	const current = internals(stage).pictures.children[0].children[0] as Sprite
	expect(current.texture).toBe(hero)
	expect(pair()).toBeUndefined()
	await finish
	guest.destroy(true)
	hero.destroy(true)
})

it('shades only the designated portrait, respects manual focus and restores its current face on a light switch', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: true }))
	const canvas = portraitCanvas()
	const stage = createStage()
	const original = new Texture()
	const smile = new Texture()
	const window = {
		get: (id: string) => (id.endsWith('/smile') ? smile : original),
		stature: () => undefined,
	} as unknown as AssetWindow
	const state = [
		action('show', { slot: 'left' }, 'hero/coat/calm'),
		action('show', { slot: 'right' }, 'guest/coat/calm'),
		action('shadow', { target: 'guest', mode: 'on' }),
		action('zoom', { scale: 1.2, target: 'left' }),
	].reduce(direct, emptyStage())
	state.text = { kind: 'dialogue', speaker: 'guest', content: [] }
	const portraits = () =>
		internals(stage).pictures.children.map(
			(p) => (p.children[0] as Sprite).texture,
		)
	stage.characterLighting = false
	await stage.commit(state, window, [], true)
	expect(canvas).not.toHaveBeenCalled()
	stage.characterLighting = true
	const [hero, concealed] = portraits()
	expect(hero).toBe(original)
	expect(concealed).not.toBe(original)
	expect(internals(stage).pictures.children[0].tint).toBe(0xffffff)
	const face = action('face', { duration: 0.3 }, 'guest/coat/smile')
	const listening = direct(state, face)
	await stage.commit(listening, window, [face])
	const shadedSmile = portraits()[1]
	expect(shadedSmile).not.toBe(smile)
	expect(shadedSmile).not.toBe(concealed)
	stage.characterLighting = false
	expect(portraits()[1]).toBe(smile)
	stage.characterLighting = true
	expect(portraits()[1]).toBe(shadedSmile)
	const reveal = action('shadow', { target: 'guest', mode: 'off' })
	await stage.commit(direct(listening, reveal), window, [reveal])
	expect(portraits()[1]).toBe(smile)
	smile.destroy(true)
	expect(shadedSmile.destroyed).toBe(true)
	original.destroy(true)
	expect(concealed.destroyed).toBe(true)
})

it('snaps expression changes under reduced motion without allocating a composite', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: true }))
	const stage = createStage()
	const pair = recordComposite(stage)
	const first = direct(
		emptyStage(),
		action('show', { slot: 'left' }, 'hero/coat/calm'),
	)
	await stage.commit(first, assets, [], true)
	const face = action('face', { duration: 0.4 }, 'hero/coat/smile')
	await stage.commit(direct(first, face), assets, [face])
	expect(pair()).toBeUndefined()
	expect(internals(stage).pictures.children[0].children[0].alpha).toBe(1)
})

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
	const pair = recordComposite(stage)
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
	expect(pictures.children[1].alpha).toBe(1)
	expect(pair()?.map((child) => Math.round(child.alpha * 255))).toEqual([
		127, 128,
	])
	stage.complete()
	await finished
})

it('keeps both expressions together throughout concurrent face and move animations', async () => {
	const stage = createStage()
	const pair = recordComposite(stage)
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
	expect(pair()?.map((child) => [child.x, child.y])).toEqual([
		[0, 0],
		[0, 0],
	])
	expect(portrait.children).toHaveLength(1)
	stage.complete()
	await finished
	expect(portrait.x).toBe(240)
	expect(portrait.children).toHaveLength(1)
})

it('picks the top visible portrait in canvas coordinates after zoom and movement', async () => {
	const stage = createStage()
	Object.defineProperties(stage.app, {
		screen: { value: { width: 960, height: 540 } },
		canvas: {
			value: {
				getBoundingClientRect: () => ({
					left: 100,
					top: 50,
					right: 580,
					bottom: 320,
					width: 480,
					height: 270,
				}),
			},
		},
	})
	const state = [
		action('show', { slot: 'left' }, 'guest/coat/calm'),
		action('show', { slot: 'right' }, 'host/coat/calm'),
		action('move', { slot: 'right', target: 'left' }),
		action('zoom', { scale: 1.5, target: 'center' }),
	].reduce(direct, emptyStage())
	await stage.commit(state, assets, [], true)
	expect(stage.characterAt(160, 185)).toBe('host')
	expect(stage.characterAt(420, 185)).toBeUndefined()
	expect(stage.characterAt(90, 185)).toBeUndefined()
	await stage.commit({ ...state, cg: 'cg-window' }, assets, [], true)
	expect(stage.characterAt(160, 185)).toBeUndefined()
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
