import { readFile } from 'node:fs/promises'
import type { Character } from '@novelive/format/model'
import sharp from 'sharp'
import type { Dimensions } from '../../pipeline/art/check'
import {
	compileImagePrompt,
	type Drawing,
	type PainterSlots,
} from '../../pipeline/art/prompt'
import {
	rankSpriteStyleReferences,
	styleReferenceSelectionLimit,
} from '../../style-reference-ranking'
import type { StepContext, StyleReferenceRecord } from '../types'

/**
 * 样本与手动试画共用的出图基建：参考图挑选、提示词拼装（生产线同一套
 * compileImagePrompt）、无损 webp 落盘。
 */
/** 图片渲染句柄不可用时的步骤失败原因（配置缺失是 invalid_config 语义）。 */
export function renderUnavailable(): never {
	throw {
		code: 'invalid_config',
		message: '图片模型没有配置，先在设置里填好图片模型的地址和模型名',
	}
}

/**
 * 可用于出图参考的原图：origin=original 且彩色（黑白不作画风参考，
 * decisions/Re0 实跑：黑白内页插图只载人不载画风）。样本永不作
 * 生成样本的参考——「只从原图生成，不拿样本再生成样本」。
 */
export function usableOriginals(
	references: readonly StyleReferenceRecord[],
): StyleReferenceRecord[] {
	return references.filter(
		(reference) =>
			reference.origin === 'original' && reference.color !== 'mono',
	)
}

/**
 * 给一张待出的图挑画风参考图（契约与 spec W4：按素材类型挑、立绘再按
 * figure 标签的性别/年龄段、最多 4 张）：
 * - 只在同 assetType 的可用原图里挑——立绘参考用立绘、场景用场景、CG 用 CG。
 * - 立绘调用与生产线共用的 {@link rankSpriteStyleReferences}：按性别、
 *   年龄段两维分别评档（匹配 > 未标 > 冲突，性别优先于年龄段），同档位
 *   按库内顺序平分；同性别/同年龄段不足 4 张时，用未标与异性/年龄段不符
 *   的参考按序补满，不排除任何可用参考；没有任何参考匹配到已给出的维度时
 *   按库内顺序取前 `limit` 张。
 * - 场景/CG 不按性别——只按库内顺序取前 `limit` 张。
 */
export function pickStyleReferences(
	references: readonly StyleReferenceRecord[],
	assetType: 'sprite' | 'scene' | 'cg',
	figure?: { gender?: 'male' | 'female'; age?: string },
	limit = styleReferenceSelectionLimit,
): StyleReferenceRecord[] {
	const pool = usableOriginals(references).filter(
		(reference) => reference.assetType === assetType,
	)
	return assetType === 'sprite'
		? rankSpriteStyleReferences(pool, figure, limit)
		: pool.slice(0, limit)
}

/**
 * 补画无立绘原图时降级从全部可用彩色原图（cg/scene）里按人物维度挑参考。
 */
export function pickFillStyleReferences(
	references: readonly StyleReferenceRecord[],
	figure?: { gender?: 'male' | 'female'; age?: string },
	limit = styleReferenceSelectionLimit,
): StyleReferenceRecord[] {
	const spriteFirst = pickStyleReferences(references, 'sprite', figure, limit)
	if (spriteFirst.length) return spriteFirst
	return rankSpriteStyleReferences(usableOriginals(references), figure, limit)
}

/**
 * 读一组参考图为 PNG 字节（render 句柄的 refs 协议是 PNG buffer）。
 */
export async function readReferencePngBuffers(
	inside: (file: string) => string,
	references: readonly StyleReferenceRecord[],
): Promise<Buffer[]> {
	return Promise.all(
		references.map(async (reference) => {
			const path = inside(reference.file)
			const bytes = await readFile(path)
			if (reference.file.endsWith('.png')) return bytes
			return sharp(bytes).png().toBuffer()
		}),
	)
}
/**
 * 读参考图文件为 PNG 字节（render 句柄的 refs 协议是 PNG buffer，
 * pipeline/art/models.ts 按 image/png 上传）。原图是 jpg/webp 时经
 * sharp 转一次 PNG；已是 PNG 的原样读出。
 */
export async function readReferencePngs(
	ctx: StepContext,
	references: readonly StyleReferenceRecord[],
): Promise<Buffer[]> {
	return Promise.all(
		references.map(async (reference) => {
			const path = ctx.store.referenceFilePath(ctx.styleId, reference.file)
			const bytes = await readFile(path)
			if (reference.file.endsWith('.png')) return bytes
			return sharp(bytes).png().toBuffer()
		}),
	)
}

/**
 * 生产线同一套的样本/试画提示词：compileImagePrompt 把参考图声明、
 * 画风描述、外形锁、取景与 finish 固定句按 production 的顺序拼好，
 * 样本/试画与正式出图走完全相同的提示词通道——样本画出来什么样，
 * 创作者以后拿到的就是什么样（契约 §6/调研第 6 轮）。
 */
export function compileStylePrompt(input: {
	kind: 'character' | 'location' | 'cg'
	description: string
	style: string
	referenceCount: number
	characters?: readonly Character[]
	slots: PainterSlots
}): string {
	const drawing: Drawing = {
		kind: input.kind,
		description: input.description,
		style: input.style,
		references: Array.from({ length: input.referenceCount }, (_, index) => ({
			path: `reference-${index + 1}.png`,
			role: 'style' as const,
			label: `style reference ${index + 1}`,
		})),
		characters: input.characters ?? [],
		keep: [],
	}
	return compileImagePrompt(drawing, input.slots)
}

/** 渲染产物统一无损 webp 落盘（契约 §1：仓库决定图片统一存无损 WebP）。 */
export async function toLosslessWebp(png: Buffer): Promise<Buffer> {
	return sharp(png).webp({ lossless: true }).toBuffer()
}

/**
 * 样本/试画出图尺寸：立绘竖向 2:3、场景与 CG 横向 16:9。与 production 的
 * 原生出图档位一致（OpenAI 1024×1536 / 1536×864），命令层按配置协议族
 * 经 imageSize 吸附到合法像素范围。
 */
export function sampleSize(portrait: boolean): Dimensions {
	return portrait ? { width: 1024, height: 1536 } : { width: 1536, height: 864 }
}

/**
 * 样本/试画的固定角色拼成 compileImagePrompt 要的 Character：外形锁与
 * 颜色锁是提示词里人物外形的唯一来源（第 9 轮实测 run.ts 同款形状），
 * bible 条目的其余字段是空数据——样本/试画角色不属于任何作品。
 */
export function sampleCharacter(
	name: string,
	anchorFeatures: readonly string[],
	keyColors: { hair: string; eyes: string; clothing: string },
): Character {
	return {
		id: `style-sample-${name}`,
		status: 'confirmed',
		name,
		aliases: [],
		appearance: {
			description: '',
			anchorFeatures: [...anchorFeatures],
			keyColors,
		},
	}
}
