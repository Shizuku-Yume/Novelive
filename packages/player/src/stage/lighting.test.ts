import { DOMAdapter, type ICanvas, Texture, TextureSource } from 'pixi.js'
import { afterEach, expect, it, vi } from 'vitest'
import { portraitTint } from './lighting'

const scene = { cg: null, foreground: null }

afterEach(() => {
	vi.restoreAllMocks()
})

function installCanvas() {
	let resource: Uint8ClampedArray
	const getImageData = vi.fn(() => ({ data: resource }))
	const context = {
		drawImage(image: Uint8ClampedArray) {
			resource = image
		},
		getImageData,
	}
	vi.spyOn(DOMAdapter.get(), 'createCanvas').mockReturnValue({
		getContext: () => context,
	} as unknown as ICanvas)
	return getImageData
}

function background(...rgba: number[]) {
	return new Texture({
		source: new TextureSource({
			resource: Uint8ClampedArray.from(rgba),
			width: 32,
			height: 18,
		}),
	})
}

it('adapts to replacement art, ignores transparent colour and bounds attenuation at night', () => {
	const read = installCanvas()
	const night = background(12, 31, 78, 255, 255, 0, 0, 0)
	const tint = portraitTint(night, scene)
	expect(tint >> 16).toBeGreaterThanOrEqual(240)
	expect(tint >> 16).toBeLessThan((tint >> 8) & 255)
	expect((tint >> 8) & 255).toBeLessThan(tint & 255)
	expect(tint & 255).toBeLessThan(255)
	const sunset = portraitTint(background(187, 124, 63, 255), scene)
	expect(sunset >> 16).toBeGreaterThan(sunset & 255)
	expect(portraitTint(night, scene)).toBe(tint)
	expect(read).toHaveBeenCalledTimes(2)
	expect(portraitTint(background(209, 209, 209, 255), scene)).toBe(0xffffff)
	expect(portraitTint(background(0, 0, 0, 0), scene)).toBe(0xffffff)
})

it('leaves unreadable sources unchanged without retrying each beat', () => {
	const read = installCanvas().mockImplementation(() => {
		throw new DOMException('tainted', 'SecurityError')
	})
	const blocked = background(12, 15, 80, 255)
	expect(portraitTint(blocked, scene)).toBe(0xffffff)
	expect(portraitTint(blocked, scene)).toBe(0xffffff)
	expect(read).toHaveBeenCalledTimes(1)
})

it('skips overlays and missing or retired textures, even after sampling', () => {
	const read = installCanvas()
	const night = background(12, 31, 78, 255)
	expect(portraitTint(night, { ...scene, cg: 'art' })).toBe(0xffffff)
	expect(portraitTint(night, { ...scene, foreground: 'art' })).toBe(0xffffff)
	for (const texture of [null, undefined, Texture.EMPTY, new Texture()])
		expect(portraitTint(texture, scene)).toBe(0xffffff)
	expect(read).not.toHaveBeenCalled()
	expect(portraitTint(night, scene)).not.toBe(0xffffff)
	expect(portraitTint(night, { ...scene, cg: 'art' })).toBe(0xffffff)
	night.destroy(true)
	expect(portraitTint(night, scene)).toBe(0xffffff)
	expect(read).toHaveBeenCalledTimes(1)
})
