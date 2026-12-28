import {
	Container,
	type Matrix,
	type Renderer,
	Sprite,
	Texture,
	TextureSource,
} from 'pixi.js'
import { expect, it, vi } from 'vitest'
import { dissolvePortrait } from './motion'

function portraitAt(screenScale: number) {
	const stage = new Container()
	stage.scale.set(screenScale)
	stage.position.set(-37, 12)
	const portrait = stage.addChild(new Container())
	portrait.position.set(480, 540)
	const source = new TextureSource({ width: 800, height: 1200 })
	const texture = new Texture({ source })
	const [old, next] = [0.41, 0.43].map((scale) => {
		const sprite = portrait.addChild(new Sprite(texture))
		sprite.anchor.set(0.5, 1)
		sprite.scale.set(scale)
		sprite.position.set(0, -9)
		return sprite
	})
	const render = vi.fn<({ transform }: { transform: Matrix }) => void>()
	const update = dissolvePortrait(
		{ render } as unknown as Renderer,
		portrait,
		old,
		next,
		screenScale,
	)
	const composite = portrait.children[0] as Sprite
	return { portrait, old, next, render, update, composite }
}

it.each([4 / 3, 1.5, 2])(
	'projects a local portrait point to the same screen pixel during the blend and after it at %sx',
	(scale) => {
		const { portrait, next, render, update, composite } = portraitAt(scale)
		const point = { x: 34.5, y: -376.25 }
		const expected = portrait.toGlobal(point)
		const temporary = composite.texture
		update(0.5)
		const [{ transform }] = render.mock.calls[0]
		const middle = composite.toGlobal(transform.apply(point))
		expect(middle.x).toBeCloseTo(expected.x, 6)
		expect(middle.y).toBeCloseTo(expected.y, 6)
		update(1)
		expect(portrait.children[0]).toBe(next)
		expect(next.texture.destroyed).toBe(false)
		expect(temporary.destroyed).toBe(true)
		expect(next.blendMode).toBe('normal')
		expect(next.alpha).toBe(1)
	},
)

it('keeps the opaque body solid and translucent edges at the same coverage throughout the dissolve', () => {
	const { old, next, update } = portraitAt(4 / 3)
	for (const p of [0, 0.1, 0.25, 0.5, 0.75, 0.9]) {
		update(p)
		const a = Math.trunc(old.alpha * 255) / 255
		const b = Math.trunc(next.alpha * 255) / 255
		for (const coverage of [1, 0.4]) {
			const overlap = next.blendMode === 'add' ? 0 : a * b * coverage ** 2
			expect(coverage * (a + b) - overlap).toBeCloseTo(coverage, 6)
		}
		expect(b).toBeCloseTo(p, 2)
	}
	update(1)
	expect(old.destroyed).toBe(true)
})
