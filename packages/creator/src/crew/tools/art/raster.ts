import sharp from 'sharp'

// 只拦明显裁掉头部或半边身子的图；尾巴、发梢、衣角碰边不算。
export const MAX_EDGE_CONTACT_RATIO = 0.05
/** 表情图落在基准轮廓以内的比例。换了姿势的会伸到外面去。 */
export const MIN_INSIDE_BASE = 0.92
/** 裤子、衣摆常被连背景一起抠掉，用基准补得回来；缺得再多就不是同一张了。 */
export const MIN_BASE_COVER = 0.6
/** 重画机会用完后还能凑合用的下限：姿势没变，只是描边、毛发粗细有出入。 */
export const USABLE_INSIDE_BASE = 0.85
/** 图片模型常把表情图整体画大一两成；再多就是换了取景。 */
const MAX_FIT_SCALE = 0.3
const MIN_TRANSPARENT_RATIO = 0.005
export interface RasterPixels {
	width: number
	height: number
	data: Buffer
}

export async function readRgbaPixels(input: Buffer): Promise<RasterPixels> {
	const { data, info } = await sharp(input)
		.toColourspace('srgb')
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true })
	return { data, width: info.width, height: info.height }
}

export async function hasEnoughTransparency(bytes: Buffer): Promise<boolean> {
	const image = sharp(bytes)
	const meta = await image.metadata()
	if (!meta.hasAlpha) {
		return false
	}
	const { data, info } = await image.raw().toBuffer({ resolveWithObject: true })
	let transparent = 0
	for (let i = info.channels - 1; i < data.length; i += info.channels) {
		if (data[i] === 0) {
			transparent++
		}
	}
	return transparent / (info.width * info.height) >= MIN_TRANSPARENT_RATIO
}

export function measureOpaqueBounds({ data, width, height }: RasterPixels) {
	let left = width
	let right = -1
	let top = height
	let bottom = -1
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (data[(y * width + x) * 4 + 3] < 128) {
				continue
			}
			left = Math.min(left, x)
			right = Math.max(right, x)
			top = Math.min(top, y)
			bottom = y
		}
	}
	return { left, right, top, bottom }
}

/** 腿被平着裁断却没画到底边时，离底边还差几行；带脚的全身像不算。 */
export function floatingCut(raster: RasterPixels, bottom: number) {
	const { data, width, height } = raster
	const gap = height - 1 - bottom
	if (gap <= 0) return 0
	// 最后一行常是毛边，往上几行才是切口。
	const row = Math.max(0, bottom - 3) * width
	let cut = 0
	for (let x = 0; x < width; x++) if (data[(row + x) * 4 + 3] >= 128) cut++
	return cut > width * 0.15 ? gap : 0
}

/** 主体里半透明像素的占比。描边抗锯齿只有百分之几，抠坏的身体会成片透光。 */
export function translucentRatio({ data }: RasterPixels) {
	let subject = 0
	let translucent = 0
	for (let i = 3; i < data.length; i += 4) {
		if (data[i] <= 10) continue
		subject++
		if (data[i] < 230) translucent++
	}
	return subject ? translucent / subject : 0
}

interface Fit {
	scale: number
	x: number
	y: number
}

const FIT_WIDTH = 160

/** 两个剪影重合的程度，0 到 1。 */
function overlap(from: Uint8Array, to: Uint8Array, width: number, fit: Fit) {
	const height = to.length / width
	let both = 0
	let either = 0
	for (let y = 0; y < height; y++) {
		const v = Math.round((y - fit.y) / fit.scale)
		// 立绘下缘是裁断的，缩小后空出来的几行不算差异。
		if (v >= height) break
		for (let x = 0; x < width; x++) {
			const u = Math.round((x - fit.x) / fit.scale)
			const a = v >= 0 && u >= 0 && u < width ? from[v * width + u] : 0
			const b = to[y * width + x]
			both += a & b
			either += a | b
		}
	}
	return either ? both / either : 0
}

/** 表情整体画大、画小或挪了一点时，算出怎样放回基准的位置。 */
export function fitToBase(
	raster: RasterPixels,
	base: RasterPixels,
): Fit & { overlap: number } {
	const step = raster.width / FIT_WIDTH
	const height = Math.round(raster.height / step)
	const mask = ({ data, width }: RasterPixels) => {
		const out = new Uint8Array(FIT_WIDTH * height)
		for (let y = 0; y < height; y++)
			for (let x = 0; x < FIT_WIDTH; x++)
				out[y * FIT_WIDTH + x] = Number(
					data[
						(Math.floor((y + 0.5) * step) * width +
							Math.floor((x + 0.5) * step)) *
							4 +
							3
					] >= 128,
				)
		return out
	}
	const from = mask(raster)
	const to = mask(base)
	const box = (mask: Uint8Array) => {
		let [left, top, right, bottom] = [FIT_WIDTH, height, -1, -1]
		for (let i = 0; i < mask.length; i++) {
			if (!mask[i]) continue
			const x = i % FIT_WIDTH
			const y = Math.floor(i / FIT_WIDTH)
			left = Math.min(left, x)
			right = Math.max(right, x)
			top = Math.min(top, y)
			bottom = Math.max(bottom, y)
		}
		return { left, top, width: right - left + 1, height: bottom - top + 1 }
	}
	const drawn = box(from)
	const wanted = box(to)
	const guess = wanted.height / drawn.height
	let best: Fit = { scale: 1, x: 0, y: 0 }
	let score = 0
	// 从原样和「外框对齐」两处起步：整体画大一两成时，只从原样起步会停在半路。
	for (const start of [
		best,
		{
			scale: guess,
			x:
				wanted.left + wanted.width / 2 - (drawn.left + drawn.width / 2) * guess,
			y: wanted.top - drawn.top * guess,
		},
	]) {
		if (Math.abs(start.scale - 1) > MAX_FIT_SCALE) continue
		let here = start
		let value = overlap(from, to, FIT_WIDTH, here)
		for (let size = 1; size >= 0.125; size /= 2)
			for (let moved = true; moved; ) {
				moved = false
				for (const [ds, dx, dy] of [
					[1, 0, 0],
					[-1, 0, 0],
					[0, 1, 0],
					[0, -1, 0],
					[0, 0, 1],
					[0, 0, -1],
				]) {
					// 缩放绕着画面中线，横向不会跟着跑。
					const scale = here.scale + ds * size * 0.01
					if (Math.abs(scale - 1) > MAX_FIT_SCALE) continue
					const next = {
						scale,
						x: here.x + dx * size - (ds * size * 0.01 * FIT_WIDTH) / 2,
						y: here.y + dy * size,
					}
					const nextValue = overlap(from, to, FIT_WIDTH, next)
					if (nextValue <= value) continue
					here = next
					value = nextValue
					moved = true
				}
			}
		if (value > score) {
			best = here
			score = value
		}
	}
	return {
		scale: best.scale,
		x: best.x * step,
		y: best.y * step,
		overlap: score,
	}
}

/**
 * 把表情放回同样的大小和位置。
 */
export function registerToBase(
	raster: RasterPixels,
	base: RasterPixels,
	{ scale, x: left, y: top }: Fit,
): RasterPixels {
	const { width, height } = base
	const still =
		Math.abs(scale - 1) < 0.002 && Math.abs(left) < 1 && Math.abs(top) < 1
	if (still) return raster
	const data = Buffer.alloc(width * height * 4)
	const pixel = (u: number, v: number, c: number) =>
		u < 0 || v < 0 || u >= width || v >= height
			? 0
			: raster.data[(v * width + u) * 4 + c]
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const at = (y * width + x) * 4
			const u = (x - left) / scale
			const v = (y - top) / scale
			const u0 = Math.floor(u)
			const v0 = Math.floor(v)
			const fu = u - u0
			const fv = v - v0
			const weights = [
				(1 - fu) * (1 - fv),
				fu * (1 - fv),
				(1 - fu) * fv,
				fu * fv,
			]
			const alphas = [
				pixel(u0, v0, 3),
				pixel(u0 + 1, v0, 3),
				pixel(u0, v0 + 1, 3),
				pixel(u0 + 1, v0 + 1, 3),
			].map((a, i) => a * weights[i])
			const alpha = alphas[0] + alphas[1] + alphas[2] + alphas[3]
			if (!alpha) continue
			for (let c = 0; c < 3; c++)
				data[at + c] = Math.round(
					(pixel(u0, v0, c) * alphas[0] +
						pixel(u0 + 1, v0, c) * alphas[1] +
						pixel(u0, v0 + 1, c) * alphas[2] +
						pixel(u0 + 1, v0 + 1, c) * alphas[3]) /
						alpha,
				)
			data[at + 3] = Math.round(alpha)
		}
	return { ...raster, data }
}

export function baseCoverage(raster: RasterPixels, base: RasterPixels) {
	let both = 0
	let drawn = 0
	let wanted = 0
	for (let i = 3; i < base.data.length; i += 4) {
		const a = Number(raster.data[i] >= 128)
		const b = Number(base.data[i] >= 128)
		both += a & b
		drawn += a
		wanted += b
	}
	return { inside: both / (drawn || 1), cover: both / (wanted || 1) }
}

/** 轮廓以基准为准：多出来的收掉，缺的用基准补上。 */
export function followOutline({ data }: RasterPixels, base: RasterPixels) {
	for (let i = 0; i < data.length; i += 4) {
		const outline = base.data[i + 3]
		const alpha = Math.min(data[i + 3], outline)
		if (alpha === outline) {
			data[i + 3] = alpha
			continue
		}
		const cover = outline ? alpha / outline : 0
		for (let c = 0; c < 3; c++)
			data[i + c] = Math.round(
				data[i + c] * cover + base.data[i + c] * (1 - cover),
			)
		data[i + 3] = outline
	}
}

export function edgeContactCount(
	{ data, width, height }: RasterPixels,
	edge: 'top' | 'left' | 'right',
): number {
	let count = 0
	if (edge === 'top') {
		for (let x = 0; x < width; x++) {
			if (data[x * 4 + 3] >= 128) {
				count++
			}
		}
		return count
	}
	const x = edge === 'left' ? 0 : width - 1
	for (let y = 0; y < height; y++) {
		if (data[(y * width + x) * 4 + 3] >= 128) {
			count++
		}
	}
	return count
}

/** 假透明的棋盘格每格十几像素起；更细的黑白相间是刀剑、银饰的反光。 */
export function hasCheckerboardBackground({
	data,
	width,
	height,
}: RasterPixels): boolean {
	const hasRuns = (length: number, at: (offset: number) => number) => {
		let previous = -1
		let start = 0
		const lengths: number[] = []
		for (let i = 0; i < length; i++) {
			const idx = at(i)
			const [red, green, blue, alpha] = data.subarray(idx, idx + 4)
			const grey = Math.max(red, green, blue) - Math.min(red, green, blue) < 9
			const shade = alpha > 245 && grey && red >= 145 ? Number(red >= 224) : -1
			if (shade === previous) {
				continue
			}
			if (shade === -1 || previous === -1) {
				lengths.length = 0
			} else {
				lengths.push(i - start)
				if (lengths.length > 6) {
					lengths.shift()
				}
				if (
					lengths.length === 6 &&
					Math.min(...lengths) >= 8 &&
					Math.max(...lengths) - Math.min(...lengths) <= 2
				) {
					return true
				}
			}
			start = i
			previous = shade
		}
		return false
	}
	return (
		[0.1, 0.25, 0.5, 0.75, 0.9].some((fraction) =>
			hasRuns(width, (x) => (Math.floor(height * fraction) * width + x) * 4),
		) &&
		[0.1, 0.25, 0.5, 0.75, 0.9].some((fraction) =>
			hasRuns(height, (y) => (y * width + Math.floor(width * fraction)) * 4),
		)
	)
}
