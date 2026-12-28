import { CanvasSource, DOMAdapter, Texture } from 'pixi.js'
import type { StageState } from '../contract/stage'

// AssetWindow replaces the Texture on a hot reload, even if the asset id is unchanged.
const tones = new WeakMap<Texture, number>()
const shadows = new WeakMap<Texture, Texture>()

/** 只给明确指定的立绘遮光。按膝上构图从脸到肩淡出，保留衣着和原图透明边缘。 */
export function portraitShadow(original: Texture) {
	const cached = shadows.get(original)
	if (cached) return cached
	const { width, height } = original
	const canvas = DOMAdapter.get().createCanvas(width, height)
	const context = canvas.getContext('2d')
	if (!context) return original
	context.drawImage(original.source.resource, 0, 0, width, height)
	context.globalCompositeOperation = 'source-atop'
	const shade = context.createLinearGradient(0, height * 0.22, 0, height * 0.36)
	shade.addColorStop(0, 'rgba(13, 18, 23, 0.83)')
	shade.addColorStop(1, 'rgba(13, 18, 23, 0.27)')
	context.fillStyle = shade
	context.fillRect(0, 0, width, height)
	const shadow = new Texture({ source: new CanvasSource({ resource: canvas }) })
	shadows.set(original, shadow)
	original.once('destroy', () => shadow.destroy(true))
	return shadow
}

function sampleTone(texture: Texture) {
	const width = 32
	const height = 18
	const context = DOMAdapter.get().createCanvas(width, height).getContext('2d')
	if (!context) return 0xffffff
	context.drawImage(texture.source.resource, 0, 0, width, height)
	let data: Uint8ClampedArray
	try {
		data = context.getImageData(0, 0, width, height).data
	} catch (error) {
		// A cross-origin image may display but disallow pixel readback.
		if (error instanceof DOMException && error.name === 'SecurityError')
			return 0xffffff
		throw error
	}
	let r = 0
	let g = 0
	let b = 0
	let weight = 0
	for (let i = 0; i < data.length; i += 4) {
		const alpha = data[i + 3]
		r += data[i] * alpha
		g += data[i + 1] * alpha
		b += data[i + 2] * alpha
		weight += alpha
	}
	if (!weight) return 0xffffff
	r /= weight
	g /= weight
	b /= weight
	// Keep every channel at least 240 so even a fully dimmed listener
	// retains 240 × 222 / 255 ≈ 209 (82%) of the original drawing.
	const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
	const exposure = 255 - 9 * Math.max(0, 1 - luma / 160)
	const peak = Math.max(r, g, b)
	const channel = (value: number) =>
		Math.round(exposure - Math.min(6, (peak - value) * 0.09))
	return (channel(r) << 16) | (channel(g) << 8) | channel(b)
}

/** Multiplicative RGB for the portrait container only; white leaves it unchanged. */
export function portraitTint(
	background: Texture | null | undefined,
	state: Pick<StageState, 'cg' | 'foreground'>,
) {
	if (
		state.cg ||
		state.foreground ||
		!background ||
		background === Texture.EMPTY ||
		background.destroyed ||
		!background.source.resource
	)
		return 0xffffff
	const cached = tones.get(background)
	if (cached !== undefined) return cached
	const tint = sampleTone(background)
	tones.set(background, tint)
	return tint
}
