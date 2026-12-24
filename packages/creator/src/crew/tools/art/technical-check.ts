import sharp from 'sharp'
import {
	edgeContactCount,
	fitToBase,
	floatingCut,
	followOutline,
	hasCheckerboardBackground,
	hasEnoughTransparency,
	MAX_EDGE_CONTACT_RATIO,
	MIN_BASE_OVERLAP,
	measureOpaqueBounds,
	readRgbaPixels,
	registerToBase,
	translucentRatio,
	USABLE_BASE_OVERLAP,
} from './raster'
import type { ArtTechnicalCheckResult } from './types'

export async function runDeterministicImageChecks(
	input: Buffer,
	target: { width: number; height: number },
	options: {
		transparent: boolean
		base?: Buffer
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

	if (options.transparent) {
		if (!(await hasEnoughTransparency(png))) {
			return { ok: false, issue: '全透明像素不足，未能正确抠除背景。', png }
		}
		let raster = await readRgbaPixels(png)
		if (hasCheckerboardBackground(raster)) {
			return { ok: false, issue: '立绘绘制了棋盘格背景。', png }
		}
		// 表情只该改脸：放回基准的大小和位置，轮廓以基准为准，换表情时人不会跳。
		if (options.base) {
			const base = await readRgbaPixels(options.base)
			const fit = fitToBase(raster, base)
			const close = fit.overlap >= MIN_BASE_OVERLAP
			// 差得多说明换了姿势；只差一点的（多是毛茸茸的动物）放回原位，不硬裁轮廓。
			if (close || fit.overlap >= USABLE_BASE_OVERLAP) {
				raster = registerToBase(raster, base, fit)
				if (close) followOutline(raster, base)
				const { width, height } = raster
				png = await sharp(raster.data, { raw: { width, height, channels: 4 } })
					.png()
					.toBuffer()
			}
			if (!close)
				return {
					ok: false,
					issue: '人物的姿势或轮廓和基准图对不上，请保持原样只改表情。',
					png,
					usable: fit.overlap >= USABLE_BASE_OVERLAP,
				}
		}
		const frame = measureOpaqueBounds(raster)
		if (frame.right < 0) {
			return { ok: false, issue: '立绘是空白的。', png }
		}
		// 表情照已定稿的基准画，基准本来就顶边时不能再要求画小。
		if (
			!options.base &&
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
		const gap = options.base ? 0 : floatingCut(raster, frame.bottom)
		if (gap)
			png = await sharp(png)
				.extract({
					left: 0,
					top: 0,
					width: raster.width,
					height: raster.height - gap,
				})
				.extend({ top: gap, background: { r: 0, g: 0, b: 0, alpha: 0 } })
				.png()
				.toBuffer()
	}

	return {
		ok: true,
		png,
		width: target.width,
		height: target.height,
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
