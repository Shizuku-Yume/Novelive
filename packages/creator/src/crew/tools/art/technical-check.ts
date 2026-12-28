import sharp from 'sharp'
import { isStorageError } from '../../../fs-error'
import {
	baseCoverage,
	edgeContactCount,
	fitToBase,
	floatingCut,
	followOutline,
	hasCheckerboardBackground,
	hasEnoughTransparency,
	MAX_EDGE_CONTACT_RATIO,
	MIN_BASE_COVER,
	MIN_INSIDE_BASE,
	measureOpaqueBounds,
	readRgbaPixels,
	registerToBase,
	translucentRatio,
	USABLE_INSIDE_BASE,
} from './raster'
import type {
	ArtImageEngine,
	ArtImageRenderResult,
	ArtTechnicalCheckResult,
} from './types'

export async function preparePaintCandidates(
	engine: ArtImageEngine,
	rendered: ArtImageRenderResult,
	target: { width: number; height: number },
	options: Parameters<typeof runDeterministicImageChecks>[2],
	signal?: AbortSignal,
) {
	const prepared: { imageData: Buffer; issue?: string }[] = []
	let primary: Extract<ArtTechnicalCheckResult, { ok: true }> | undefined
	let failed: Extract<ArtTechnicalCheckResult, { ok: false }> | undefined
	let failure: unknown
	for (let bytes of [rendered.bytes, ...(rendered.additionalImages ?? [])]) {
		signal?.throwIfAborted()
		try {
			if (engine.postprocessEnabled && engine.upscaleImage) {
				bytes = await engine.upscaleImage({
					bytes,
					targetWidth: target.width,
					targetHeight: target.height,
					transparent: options.transparent,
					signal,
				})
			}
			signal?.throwIfAborted()
			const check = await runDeterministicImageChecks(bytes, target, options)
			if (check.ok) {
				primary ??= check
				prepared.push({ imageData: check.png })
			} else {
				if (!failed?.png) failed = check
				if (check.png)
					prepared.push({
						imageData: check.png,
						issue: `${check.usable ? '构图' : '技术检查'}：${check.issue}`,
					})
			}
		} catch (error) {
			if (signal?.aborted || isStorageError(error)) throw error
			failure = error
		}
	}
	if (!primary && failure) throw failure
	const checkResult = primary ?? failed
	if (!checkResult) throw failure
	// The primary receipt and review always refer to the first passing candidate.
	const first = prepared.findIndex((image) => !image.issue)
	if (first > 0) prepared.unshift(...prepared.splice(first, 1))
	return { prepared, checkResult }
}

export async function runDeterministicImageChecks(
	input: Buffer,
	target: { width: number; height: number },
	options: {
		transparent: boolean
		base?: Buffer
		poseVariant?: boolean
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
		if (options.base && !options.poseVariant) {
			const base = await readRgbaPixels(options.base)
			const fit = fitToBase(raster, base)
			const placed = registerToBase(raster, base, fit)
			const { inside, cover } = baseCoverage(placed, base)
			// 连大小都变了还缺一大块，就不是被抠掉，是另画了一张。
			const resized = Math.abs(fit.scale - 1) > 0.05
			const near =
				inside >= USABLE_INSIDE_BASE &&
				cover >= (resized ? 0.9 : MIN_BASE_COVER)
			const close = near && inside >= MIN_INSIDE_BASE
			// 差得多说明换了姿势；只差一点的（多是毛茸茸的动物）放回原位，不硬裁轮廓。
			if (near) {
				raster = placed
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
					usable: near,
				}
		}
		const frame = measureOpaqueBounds(raster)
		if (frame.right < 0) {
			return { ok: false, issue: '立绘是空白的。', png }
		}
		// 表情照已定稿的基准画，基准本来就顶边时不能再要求画小。
		if (
			(!options.base || options.poseVariant) &&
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
