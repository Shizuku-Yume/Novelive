import { readFile } from 'node:fs/promises'
import type { Character } from '@novelive/format/model'
import sharp from 'sharp'
import type { Dimensions } from '../../pipeline/art/check'
import {
	compileImagePrompt,
	type Drawing,
	type PainterSlots,
} from '../../pipeline/art/prompt'
import type { StepContext, StyleReferenceRecord } from '../types'

/**
 * samples/trial 共用的出图基建：参考图挑选、提示词拼装（生产线同一套
 * compileImagePrompt）、无损 webp 落盘。步内条目级断点由各步自己
 * 实现（samples 按 slot 键查样本条目，trial 按版本号查 trials 记录）。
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

/** 性别匹配分数：性别一致 2 分；无性别标签 1 分（场景/男装女装不明的图仍可用）；不符 0 分。 */
function genderScore(reference: StyleReferenceRecord, gender: string): number {
	const tagged = reference.tags?.gender
	if (!tagged) return 1
	return tagged === gender ? 2 : 0
}

/**
 * 年龄段匹配加分：一致 +1。无年龄段标签不加不减——年龄段是参考特征
 * 不是硬约束（性别决定画出来像不像，年龄影响小得多）。
 */
function ageScore(reference: StyleReferenceRecord, age: string): number {
	const tagged = reference.tags?.age
	if (!tagged) return 0
	return tagged === age ? 1 : 0
}

/**
 * 给一张待出的图挑画风参考图（契约与 spec W4：按素材类型挑、立绘再按
 * figure 标签的性别/年龄段、最多 4 张）：
 * - 只在同 assetType 的可用原图里挑——立绘参考用立绘、场景用场景、CG 用 CG。
 * - 立绘按性别过滤（0 分的排除），再按（性别分 + 年龄分）降序、
 *   库内顺序平分 tiebreak，取前 4 张；不到 4 张时若排除后池子空了，
 *   放宽性别限制（无标签图兜底已在 1 分档）。
 * - 场景/CG 不按性别——多人场景图里的角色也是画风载体。
 */
export function pickStyleReferences(
	references: readonly StyleReferenceRecord[],
	assetType: 'sprite' | 'scene' | 'cg',
	figure?: { gender: 'male' | 'female'; age?: string },
	limit = 4,
): StyleReferenceRecord[] {
	const pool = usableOriginals(references).filter(
		(reference) => reference.assetType === assetType,
	)
	if (assetType !== 'sprite' || !figure) return pool.slice(0, limit)
	const scored = pool.map((reference, index) => ({
		reference,
		index,
		score:
			genderScore(reference, figure.gender) * 10 +
			(figure.age ? ageScore(reference, figure.age) : 0),
		excluded: genderScore(reference, figure.gender) === 0,
	}))
	const available = scored.filter((entry) => !entry.excluded)
	const ranked = (available.length ? available : scored)
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, limit)
	return ranked.map((entry) => entry.reference)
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
 * 样本/试画出图尺寸：立绘竖向、场景与 CG 横向。与 production 的
 * 原生出图档位一致（gpt-image 类 1024×1536 / 1536×1024），不依赖
 * 工程侧的 outputSize——画风库没有工程，后处理/缩放不在这里做。
 */
export function sampleSize(portrait: boolean): Dimensions {
	return portrait
		? { width: 1024, height: 1536 }
		: { width: 1536, height: 1024 }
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
