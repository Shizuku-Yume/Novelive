import sharp from 'sharp'

const DEFAULT_ACCENT = '#5b6d9a'
const HUE_BUCKETS = 24
const BUCKET_DEGREES = 360 / HUE_BUCKETS

type Bucket = {
	weight: number
	cos: number
	sin: number
	sat: number
	light: number
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value))
}

function rgbToHsl(
	r: number,
	g: number,
	b: number,
): { h: number; s: number; l: number } {
	const rn = r / 255
	const gn = g / 255
	const bn = b / 255
	const max = Math.max(rn, gn, bn)
	const min = Math.min(rn, gn, bn)
	const d = max - min
	const l = (max + min) / 2
	if (d === 0) return { h: 0, s: 0, l }
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
	let h = 0
	if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60
	else if (max === gn) h = ((bn - rn) / d + 2) * 60
	else h = ((rn - gn) / d + 4) * 60
	return { h, s, l }
}

function hslToHex(h: number, s: number, l: number): string {
	const hue = ((h % 360) + 360) % 360
	const c = (1 - Math.abs(2 * l - 1)) * s
	const x = c * (1 - Math.abs(((hue / 60) % 2) - 1))
	const m = l - c / 2
	let r1 = 0
	let g1 = 0
	let b1 = 0
	if (hue < 60) [r1, g1, b1] = [c, x, 0]
	else if (hue < 120) [r1, g1, b1] = [x, c, 0]
	else if (hue < 180) [r1, g1, b1] = [0, c, x]
	else if (hue < 240) [r1, g1, b1] = [0, x, c]
	else if (hue < 300) [r1, g1, b1] = [x, 0, c]
	else [r1, g1, b1] = [c, 0, x]
	const toHex = (value: number) =>
		clamp(Math.round((value + m) * 255), 0, 255)
			.toString(16)
			.padStart(2, '0')
	return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`
}

/**
 * 纯函数：从 RGBA 像素缓冲区确定性地提取作品默认主色（#rrggbb）。
 * 将有效彩色像素按 15° 色相分 24 桶按饱和度加权统计，选出主色相桶并把
 * 饱和度与明度钳位到亮/暗界面与播放器均可读的区间；全灰阶或全透明时
 * 给出稳定的灰阶或默认主色。
 */
export function deriveAccentFromPixels(
	rgba: Uint8Array | Uint8ClampedArray,
	width: number,
	height: number,
): string {
	if (width <= 0 || height <= 0) return DEFAULT_ACCENT
	const totalPixels = Math.min(
		Math.floor(width * height),
		Math.floor(rgba.length / 4),
	)
	if (totalPixels <= 0) return DEFAULT_ACCENT

	const buckets: Bucket[] = Array.from({ length: HUE_BUCKETS }, () => ({
		weight: 0,
		cos: 0,
		sin: 0,
		sat: 0,
		light: 0,
	}))

	let opaqueWeight = 0
	let sumR = 0
	let sumG = 0
	let sumB = 0

	for (let i = 0; i < totalPixels; i++) {
		const offset = i * 4
		const a = rgba[offset + 3]
		if (a < 128) continue
		const r = rgba[offset]
		const g = rgba[offset + 1]
		const b = rgba[offset + 2]
		const alphaWeight = a / 255
		opaqueWeight += alphaWeight
		sumR += r * alphaWeight
		sumG += g * alphaWeight
		sumB += b * alphaWeight

		const { h, s, l } = rgbToHsl(r, g, b)
		if (s < 0.14 || l < 0.08 || l > 0.92) continue

		const weight = s * (1 - Math.abs(2 * l - 1) * 0.5) * alphaWeight
		const index = Math.floor((((h % 360) + 360) % 360) / BUCKET_DEGREES)
		const bucket = buckets[index]
		const rad = (h * Math.PI) / 180
		bucket.weight += weight
		bucket.cos += Math.cos(rad) * weight
		bucket.sin += Math.sin(rad) * weight
		bucket.sat += s * weight
		bucket.light += l * weight
	}

	let best: Bucket | undefined
	for (const bucket of buckets) {
		if (bucket.weight > (best?.weight ?? 0)) best = bucket
	}

	if (best && best.weight > 0) {
		const hue = ((Math.atan2(best.sin, best.cos) * 180) / Math.PI + 360) % 360
		const sat = clamp(best.sat / best.weight, 0.36, 0.72)
		const light = clamp(best.light / best.weight, 0.36, 0.56)
		return hslToHex(hue, sat, light)
	}

	if (opaqueWeight <= 0) return DEFAULT_ACCENT
	const { h, s, l } = rgbToHsl(
		sumR / opaqueWeight,
		sumG / opaqueWeight,
		sumB / opaqueWeight,
	)
	return hslToHex(h, clamp(s, 0, 0.25), clamp(l, 0.38, 0.56))
}

/**
 * 从主视觉图片字节（webp/png/jpg 等）降采样后提取默认主色（#rrggbb）。
 */
export async function deriveAccentFromImage(
	bytes: Buffer | Uint8Array,
): Promise<string> {
	const { data, info } = await sharp(bytes)
		.resize(48, 48, { fit: 'inside', withoutEnlargement: true })
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	return deriveAccentFromPixels(data, info.width, info.height)
}
