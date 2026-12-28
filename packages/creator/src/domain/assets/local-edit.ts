import sharp from 'sharp'
import { DomainAssetError } from './webp'

export interface LocalEdit {
	x: number
	y: number
	width: number
	height: number
	change: string
}

export function validLocalEdit(edit: LocalEdit) {
	const { x, y, width, height, change } = edit
	return (
		[x, y, width, height].every(Number.isInteger) &&
		x >= 0 &&
		y >= 0 &&
		width > 0 &&
		height > 0 &&
		x + width <= 1000 &&
		y + height <= 1000 &&
		width * height < 1000 * 1000 &&
		typeof change === 'string' &&
		!!change.trim()
	)
}

/** The plan uses thousandths of the approved frame, not the size of a review thumbnail. */
export async function prepareLocalEdit(
	base: Buffer,
	edit: LocalEdit,
): Promise<LocalPatch> {
	if (!validLocalEdit(edit))
		throw new DomainAssetError(
			'invalid_image',
			'请核对要改的局部范围和道具变化。',
		)
	const { width, height } = await sharp(base).metadata()
	const left = Math.floor((edit.x * width) / 1000)
	const top = Math.floor((edit.y * height) / 1000)
	const area = {
		left,
		top,
		width: Math.ceil(((edit.x + edit.width) * width) / 1000) - left,
		height: Math.ceil(((edit.y + edit.height) * height) / 1000) - top,
	}
	if (area.width === width && area.height === height)
		throw new DomainAssetError('invalid_image', '局部变化不能覆盖整张背景。')
	return {
		base,
		width,
		height,
		area,
		async crop(image: Buffer) {
			if (image !== base) {
				const size = await sharp(image).metadata()
				if (size.width !== width || size.height !== height)
					throw new DomainAssetError(
						'invalid_image',
						'局部修改的参考图与基准图尺寸不一致。',
					)
			}
			return sharp(image).extract(area).png().toBuffer()
		},
	}
}

export interface LocalPatch {
	base: Buffer
	width: number
	height: number
	area: { left: number; top: number; width: number; height: number }
	crop(image: Buffer): Promise<Buffer>
}

/** Check the actual candidate after encoding: a lossy second WebP pass would alter even distant pixels. */
export async function compositeLocalEdit(patch: LocalPatch, image: Uint8Array) {
	const { base, area, width } = patch
	const { left, top } = area
	const tile = await sharp(image).metadata()
	if (tile.width !== area.width || tile.height !== area.height)
		throw new DomainAssetError('invalid_image', '局部图尺寸与选区不一致。')
	const input = Buffer.from(image.buffer, image.byteOffset, image.byteLength)
	const bytes = await sharp(base)
		.composite([{ input, left, top }])
		.webp({ lossless: true })
		.toBuffer()
	const before = await sharp(base).ensureAlpha().raw().toBuffer()
	const decoded = await sharp(bytes).ensureAlpha().raw().toBuffer()
	// 将选区恢复为底图，整幅逐字节比较，包含边缘和透明通道。
	for (let row = top; row < top + area.height; row++) {
		const offset = (row * width + left) * 4
		before.copy(decoded, offset, offset, offset + area.width * 4)
	}
	if (!before.equals(decoded))
		throw new DomainAssetError(
			'invalid_image',
			'局部变体改变了选区之外的画面，未保存候选。',
		)
	return bytes
}
