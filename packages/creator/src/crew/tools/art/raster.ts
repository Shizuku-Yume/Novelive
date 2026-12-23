import sharp from 'sharp'

// 只拦明显裁掉头部或半边身子的图；尾巴、发梢、衣角碰边不算。
export const MAX_EDGE_CONTACT_RATIO = 0.05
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

/**
 * 表情沿用基准的轮廓：离轮廓较远的零星像素是画外杂线，清掉。
 * 清掉的多说明整个人画偏了，保持原样交给对齐检查。
 */
export function clearStrayPixels(raster: RasterPixels, base: RasterPixels) {
	const { width, height, data } = raster
	const reach = Math.ceil(width * 0.02)
	const spread = (from: Uint8Array, length: number, step: number) => {
		const out = new Uint8Array(from.length)
		const lines = from.length / length
		for (let line = 0; line < lines; line++) {
			const start = step === 1 ? line * length : line
			let last = -reach - 1
			for (let i = 0; i < length; i++) {
				if (from[start + i * step]) last = i
				if (i - last <= reach) out[start + i * step] = 1
			}
			last = length + reach
			for (let i = length - 1; i >= 0; i--) {
				if (from[start + i * step]) last = i
				if (last - i <= reach) out[start + i * step] = 1
			}
		}
		return out
	}
	const solid = new Uint8Array(width * height)
	for (let i = 0; i < solid.length; i++)
		solid[i] = Number(base.data[i * 4 + 3] >= 128)
	const near = spread(spread(solid, width, 1), height, width)
	const stray: number[] = []
	let opaque = 0
	for (let i = 0; i < near.length; i++) {
		if (!data[i * 4 + 3]) continue
		opaque++
		if (!near[i]) stray.push(i)
	}
	if (!stray.length || stray.length > opaque * 0.03) return false
	for (const i of stray) data[i * 4 + 3] = 0
	return true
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

function crownConnects(
	raster: RasterPixels,
	base: RasterPixels,
	rows: number,
): boolean {
	const { width } = base
	const visited = new Uint8Array(rows * width)
	const connected: number[] = []
	const visit = (x: number, y: number) => {
		if (x < 0 || x >= width || y < 0 || y >= rows) {
			return
		}
		const pixel = y * width + x
		if (visited[pixel] || !base.data[pixel * 4 + 3]) {
			return
		}
		visited[pixel] = 1
		connected.push(pixel)
	}
	for (let x = 0; x < width; x++) {
		if (!raster.data[(rows * width + x) * 4 + 3]) {
			continue
		}
		for (let dx = -1; dx <= 1; dx++) {
			visit(x + dx, rows - 1)
		}
	}
	for (let i = 0; i < connected.length; i++) {
		const x = connected[i] % width
		const y = Math.floor(connected[i] / width)
		for (let dy = -1; dy <= 1; dy++) {
			for (let dx = -1; dx <= 1; dx++) {
				visit(x + dx, y + dy)
			}
		}
	}
	return visited.every((seen, pixel) => seen || !base.data[pixel * 4 + 3])
}

export function restoreExpressionCrown(
	raster: RasterPixels,
	base: RasterPixels,
): boolean {
	const { width, height } = raster
	const rows = Math.ceil(height * 0.005)
	const reference = measureOpaqueBounds({ ...base, height: rows })
	const margin = Math.ceil(width * 0.01)
	if (
		reference.top === 0 ||
		reference.top >= rows ||
		reference.right - reference.left > width * 0.05
	) {
		return false
	}
	const edited = measureOpaqueBounds({ ...raster, height: rows })
	if (
		edited.left < reference.left - margin ||
		edited.right > reference.right + margin
	) {
		return false
	}
	const seamTolerance = Math.ceil(width * 0.003)
	const covers = (source: RasterPixels, x: number) =>
		source.data[(rows * width + x) * 4 + 3] >= 128
	let overlaps = false
	for (let x = 0; x < width; x++) {
		const expected = covers(base, x)
		const below = covers(raster, x)
		if (expected && below) {
			overlaps = true
		}
		if (expected === below) {
			continue
		}
		let near = false
		for (
			let neighbor = Math.max(0, x - seamTolerance);
			neighbor <= Math.min(width - 1, x + seamTolerance);
			neighbor++
		) {
			if (covers(expected ? raster : base, neighbor)) {
				near = true
				break
			}
		}
		if (!near) {
			return false
		}
	}
	if (!overlaps || !crownConnects(raster, base, rows)) {
		return false
	}
	base.data.copy(raster.data, 0, 0, rows * width * 4)
	return true
}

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
					Math.min(...lengths) >= 3 &&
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
