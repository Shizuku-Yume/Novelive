import sharp from 'sharp'
import {
	clearStrayPixels,
	edgeContactCount,
	hasCheckerboardBackground,
	hasEnoughTransparency,
	MAX_EDGE_CONTACT_RATIO,
	measureOpaqueBounds,
	readRgbaPixels,
	restoreExpressionCrown,
	translucentRatio,
} from './raster'
import type { ArtTechnicalCheckResult } from './types'

export async function runDeterministicImageChecks(
	input: Buffer,
	target: { width: number; height: number },
	options: {
		transparent: boolean
		base?: Buffer
		variant: boolean
		/** 常人立绘从头画到膝上，画面底边必须切到身体；掌心大小的角色画全身，不算。 */
		cutAtKnees?: boolean
	},
): Promise<ArtTechnicalCheckResult> {
	let width: number | undefined
	let height: number | undefined
	let hasAlpha: boolean | undefined
	try {
		;({ width, height, hasAlpha } = await sharp(input).metadata())
	} catch (error) {
		if (!(error instanceof Error)) {
			throw error
		}
		return { ok: false, issue: '图片无法解码。' }
	}

	if (!width || !height) {
		return { ok: false, issue: '图片尺寸元数据缺失，无法校验。' }
	}

	if (options.transparent && !hasAlpha) {
		return {
			ok: false,
			issue: '透明底能力不支持（图片没有透明通道）；请换图片模型。',
			unsupported: true,
			png: await sharp(input).png().toBuffer(),
		}
	}

	if (options.base && (width !== target.width || height !== target.height)) {
		return {
			ok: false,
			issue: '差分图尺寸与基准图不一致。',
			png: await sharp(input).png().toBuffer(),
		}
	}

	const fit =
		Math.abs(width / height / (target.width / target.height) - 1) <= 0.01
			? 'fill'
			: 'cover'
	let png = await sharp(input)
		.resize({ ...target, fit, kernel: 'lanczos3' })
		.png()
		.toBuffer()

	let crownRestored = false
	if (options.transparent) {
		if (!(await hasEnoughTransparency(png))) {
			return { ok: false, issue: '全透明像素不足，未能正确抠除背景。', png }
		}
		const raster = await readRgbaPixels(png)
		const { width, height } = raster
		const encode = () =>
			sharp(raster.data, { raw: { width, height, channels: 4 } })
				.png()
				.toBuffer()
		if (hasCheckerboardBackground(raster)) {
			return { ok: false, issue: '立绘绘制了棋盘格背景。', png }
		}
		const base = options.base ? await readRgbaPixels(options.base) : undefined
		if (
			base &&
			base.width === width &&
			base.height === height &&
			clearStrayPixels(raster, base)
		)
			png = await encode()
		let frame = measureOpaqueBounds(raster)
		if (
			base &&
			!options.variant &&
			frame.top === 0 &&
			base.width === raster.width &&
			base.height === raster.height &&
			restoreExpressionCrown(raster, base)
		) {
			crownRestored = true
			png = await encode()
			if (!(await hasEnoughTransparency(png))) {
				return { ok: false, issue: '全透明像素不足，未能正确抠除背景。', png }
			}
			frame = measureOpaqueBounds(raster)
		}
		if (frame.right < 0) {
			return { ok: false, issue: '立绘是空白的。', png }
		}
		// 表情照已定稿的基准画，只看对不对得齐；基准本来就顶边时不能再要求画小。
		if (
			!base &&
			((frame.top === 0 &&
				edgeContactCount(raster, 'top') >
					raster.width * MAX_EDGE_CONTACT_RATIO) ||
				(frame.left === 0 &&
					edgeContactCount(raster, 'left') >
						raster.height * MAX_EDGE_CONTACT_RATIO) ||
				(frame.right === raster.width - 1 &&
					edgeContactCount(raster, 'right') >
						raster.height * MAX_EDGE_CONTACT_RATIO))
		) {
			return {
				ok: false,
				issue: '人物的头部或侧面超出画面，请画小一些并留出边距。',
				png,
				usable: true,
			}
		}
		if (translucentRatio(raster) > 0.15)
			return {
				ok: false,
				issue: '人物身上大片半透明，会透出背景；请重画成不透明的人物。',
				png,
				usable: true,
			}
		if (options.cutAtKnees && frame.bottom < raster.height * 0.9)
			return {
				ok: false,
				issue: '人物没有画完整，身体下半截是空的；请从头顶画到膝盖上方。',
				png,
				usable: true,
			}
		if (base) {
			const original = measureOpaqueBounds(base)
			const misaligned = (['left', 'right', 'top', 'bottom'] as const).some(
				(key) =>
					Math.abs(frame[key] - original[key]) >
					(key === 'left' || key === 'right' ? target.width : target.height) *
						0.02,
			)
			if (misaligned) {
				return {
					ok: false,
					issue: '人物的大小或位置和基准图对不齐，请保持原样只改表情。',
					png,
				}
			}
		}
	}

	return {
		ok: true,
		png,
		width: target.width,
		height: target.height,
		crownRestored,
	}
}

export function generatePlaceholderWebp(
	kind: 'character' | 'location' | 'cg',
): Promise<Buffer> {
	const portrait = kind === 'character'
	const width = portrait ? 1024 : 1920
	const height = portrait ? 1536 : 1080
	const icon =
		kind === 'character'
			? '<circle cy="-31" r="23"/><path d="M-46 36a46 46 0 0192 0z"/>'
			: kind === 'location'
				? '<path d="M-56 36l38-58 22 28 18-21 34 51z"/><circle cx="30" cy="-32" r="10"/>'
				: '<path d="M-52-37h104v74H-52z"/><path d="M-14-19l35 19-35 19z" fill="#5b5b5b"/>'
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect x="${portrait ? 80 : 0}" y="${portrait ? 80 : 0}" width="${width - (portrait ? 160 : 0)}" height="${height - (portrait ? 160 : 0)}" fill="#5b5b5b" rx="${portrait ? 40 : 0}"/><g transform="translate(${width / 2} ${height / 2 - 45})" fill="#ddd">${icon}</g><text x="50%" y="${height / 2 + 82}" text-anchor="middle" font-family="PingFang SC, Hiragino Sans GB, Microsoft YaHei, Noto Sans CJK SC, Source Han Sans SC, WenQuanYi Micro Hei, sans-serif" font-size="52" fill="#eee">需要处理</text></svg>`
	return sharp(Buffer.from(svg)).webp({ quality: 90 }).toBuffer()
}
