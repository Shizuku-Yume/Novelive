import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { effectiveDescription } from '../store'
import { type StepContext, StyleStepError } from '../types'
import {
	compileStylePrompt,
	pickStyleReferences,
	readReferencePngs,
	renderUnavailable,
	sampleCharacter,
	sampleSize,
	toLosslessWebp,
	usableOriginals,
} from './steps'

/**
 * 第 3 步：样本生成。只从原图出样本（usableOriginals 排除样本与黑白图）
 * ——样本是原图的派生，拿样本再生成样本会逐层加 GPT 味（research 第 6
 * 轮）。样本集固定（prompts/style.sample.md 的 slot plan，与正式出图同
 * 一套 compileImagePrompt 提示词通道）：立绘女性三名、男性三名，发色
 * 覆盖深/浅/鲜艳三档；场景两张（无人）；CG 两张。内容越普通越好——
 * 样本展示的是这套画风怎么画人画景，不是角色性格。
 *
 * 断点粒度是槽位：每张样本落盘并写入 references（origin=sample、
 * sampleStatus=pending、slot=槽位键）后才走下一张；中断/失败重跑时
 * 已有非 discarded 样本条目的槽位整槽跳过。槽位素材类型没有可用原图
 * 时整槽跳过并在进度里说明——缺的槽位不是失败，步骤照样完成。
 */

type SampleSlot = {
	/** 稳定槽位键：落在样本条目的 slot 字段上，断点续跑按它识别。 */
	key: string
	assetType: 'sprite' | 'scene' | 'cg'
	/** 写入样本条目的 tags——样本替原图当参考时按它匹配。 */
	tags?: { gender: 'male' | 'female' }
	/** compileImagePrompt 的 kind。 */
	kind: 'character' | 'location' | 'cg'
	/** 槽位内容简述，进进度事件的 detail。 */
	label: string
	/** 挑参考时的 figure 匹配参数（仅立绘）。 */
	figure?: { gender: 'male' | 'female' }
	/** 外形锁/颜色锁进提示词的固定角色（仅带人物的槽位）。 */
	character?: {
		name: string
		anchorFeatures: string[]
		keyColors: { hair: string; eyes: string; clothing: string }
	}
	/** 槽位中文描述（compileStylePrompt 的 description）。 */
	description: string
	/** PainterSlots：主体/姿势/光线/氛围固定写死，样本可复现。 */
	slots: {
		subject: string
		pose: string
		camera: string
		lighting: string
		mood: string
	}
	/** 立绘竖向、场景/CG 横向。 */
	portrait: boolean
	/** 立绘要透明底（正式立绘出图同样要求）；场景/CG 不透明。 */
	transparent: boolean
}

function spriteSlot(input: {
	key: string
	label: string
	gender: 'male' | 'female'
	name: string
	/** 发色特征描述（外形锁锚点）。 */
	hairFeature: string
	hairColor: string
	eyeColor: string
	/** 服装中文描述：颜色锁与内容描述共用同一措辞。 */
	costume: string
}): SampleSlot {
	return {
		key: input.key,
		assetType: 'sprite',
		tags: { gender: input.gender },
		kind: 'character',
		label: input.label,
		figure: { gender: input.gender },
		character: {
			name: input.name,
			anchorFeatures: [input.hairFeature, `${input.eyeColor}眼睛，表情中性`],
			keyColors: {
				hair: input.hairColor,
				eyes: input.eyeColor,
				clothing: input.costume,
			},
		},
		// 主体句只写一次：compileImagePrompt 的内容段全部来自 slots
		// （description 不进 character/location/cg 的最终提示词），主体句
		// 放在 slots.subject；description 是槽位的任务简报，不进提示词，
		// 两边写同一句话是内容段自我重复。
		description: `${input.name}的立绘。`,
		slots: {
			subject: `${input.name}穿着${input.costume}。`,
			pose: '自然站立，双手垂在身侧，面向观者，表情中性。',
			camera: '',
			lighting: '均匀中性光，适合放在任何背景上，没有方向性强的投影。',
			mood: '平静、中性。',
		},
		portrait: true,
		transparent: true,
	}
}

// 槽位 plan 与 prompts/style.sample.md 的 sample-roster 一一对应——提示词
// 文件描述契约，这里是契约的确定性实现；改 roster 两边一起改。
const slotPlan: readonly SampleSlot[] = [
	spriteSlot({
		key: 'sprite-female-dark',
		label: '立绘·女性·深发色（沈梧）',
		gender: 'female',
		name: '沈梧',
		hairFeature: '黑色长发扎成低马尾',
		hairColor: '黑色',
		eyeColor: '深棕色',
		costume: '藏青色立领制服',
	}),
	spriteSlot({
		key: 'sprite-female-light',
		label: '立绘·女性·浅发色（白榆）',
		gender: 'female',
		name: '白榆',
		hairFeature: '淡金色长直发',
		hairColor: '淡金色',
		eyeColor: '灰绿色',
		costume: '米白色针织连衣裙',
	}),
	spriteSlot({
		key: 'sprite-female-vivid',
		label: '立绘·女性·鲜艳发色（朱离）',
		gender: 'female',
		name: '朱离',
		hairFeature: '酒红色短发',
		hairColor: '酒红色',
		eyeColor: '琥珀色',
		costume: '深灰色连帽衫',
	}),
	spriteSlot({
		key: 'sprite-male-dark',
		label: '立绘·男性·深发色（陈松）',
		gender: 'male',
		name: '陈松',
		hairFeature: '黑色短发',
		hairColor: '黑色',
		eyeColor: '深棕色',
		costume: '深灰色立领制服',
	}),
	spriteSlot({
		key: 'sprite-male-light',
		label: '立绘·男性·浅发色（苏杭）',
		gender: 'male',
		name: '苏杭',
		hairFeature: '浅亚麻色短发',
		hairColor: '浅亚麻色',
		eyeColor: '灰蓝色',
		costume: '浅灰色西装外套',
	}),
	spriteSlot({
		key: 'sprite-male-vivid',
		label: '立绘·男性·鲜艳发色（唐枫）',
		gender: 'male',
		name: '唐枫',
		hairFeature: '赤褐色中长碎发',
		hairColor: '赤褐色',
		eyeColor: '深绿色',
		costume: '深蓝色工装夹克',
	}),
	{
		key: 'scene-classroom',
		assetType: 'scene',
		kind: 'location',
		label: '场景·白昼教室',
		description: '一间普通的学校教室，白昼，里面没有人。',
		slots: {
			subject: '一间学校教室：课桌椅整齐排列，黑板在正前方，侧面是一排大窗户。',
			pose: '',
			camera: '从教室后方向讲台方向看的平视广角构图。',
			lighting: '白昼明亮的自然光从窗户照进来。',
			mood: '安静、空旷。',
		},
		portrait: false,
		transparent: false,
	},
	{
		key: 'scene-residential',
		assetType: 'scene',
		kind: 'location',
		label: '场景·傍晚住宅街',
		description: '一条安静的住宅街，傍晚，路上没有人。',
		slots: {
			subject: '一条住宅街：两旁是低矮的住宅楼和电线杆，路面向远处延伸。',
			pose: '',
			camera: '沿街面向远处看的平视构图。',
			lighting: '傍晚的暖色天光，天空带一点橙色渐变。',
			mood: '安静、日常。',
		},
		portrait: false,
		transparent: false,
	},
	{
		key: 'cg-desk',
		assetType: 'cg',
		kind: 'cg',
		label: 'CG·窗边书桌',
		description: '一名少年坐在房间窗边的书桌前，房间里只有他一人。',
		slots: {
			subject: '一名短发的少年坐在窗边的书桌前，手边摊着一本书。',
			pose: '他坐在椅子上，上身微微前倾，目光落在书页上。',
			camera: '从房间斜后方看向窗边的半身构图。',
			lighting: '白昼柔和的自然光从窗户照进房间。',
			mood: '安静、专注。',
		},
		portrait: false,
		transparent: false,
	},
	{
		key: 'cg-window',
		assetType: 'cg',
		kind: 'cg',
		label: 'CG·窗边站立',
		description: '一名少女站在房间的窗边望向窗外，房间里只有她一人。',
		slots: {
			subject: '一名长发的少女站在窗边，望着窗外。',
			pose: '她侧身站着，一只手轻轻搭在窗框上。',
			camera: '从房间内部看向她背影方向的全身构图。',
			lighting: '白昼柔和的自然光从窗户照进房间。',
			mood: '安静、日常。',
		},
		portrait: false,
		transparent: false,
	},
]

export async function runSamples(ctx: StepContext): Promise<void> {
	if (!ctx.render) renderUnavailable()
	const render = ctx.render
	const style = await ctx.store.get(ctx.styleId)
	const styleText = effectiveDescription(style)
	if (!styleText.trim())
		throw new Error('还没有画风描述，先让前两步跑出画风描述再生成样本')

	// 断点：已有非 discarded 样本条目的槽位视为已生成（样本文件随条目
	// 一并落盘才算完成——写文件在 update 之前，崩溃的极端情况是多一份
	// 孤儿文件，不会缺样本）。discarded 是创作者明确不要这张，重跑补
	// 生成新的一张。
	const existing = new Set(
		style.references.flatMap((reference) =>
			reference.origin === 'sample' &&
			reference.slot &&
			reference.sampleStatus !== 'discarded'
				? [reference.slot]
				: [],
		),
	)
	const usable = usableOriginals(style.references)
	// 没有可用原图的素材类型整槽跳过：样本的意义是替原图当参考，
	// 没有该类参考的画风库不假装有该类样本（契约 §6：步仍完成，
	// 进度里说明跳过原因）。
	const slots = slotPlan.filter((slot) => !existing.has(slot.key))
	const skippedType = new Set<'sprite' | 'scene' | 'cg'>()
	for (const slot of slots) {
		if (!usable.some((reference) => reference.assetType === slot.assetType))
			skippedType.add(slot.assetType)
	}
	const runnable = slots.filter((slot) => !skippedType.has(slot.assetType))
	const total = runnable.length
	if (skippedType.size) {
		const names = [...skippedType]
			.map((type) => ({ sprite: '立绘', scene: '场景', cg: 'CG' })[type])
			.join('、')
		ctx.progress({
			detail: `生成样本（${names}类没有可用的彩色原图参考，对应槽位跳过）`,
			imagesDone: 0,
			imagesTotal: total,
		})
	} else {
		ctx.progress({ detail: '生成样本', imagesDone: 0, imagesTotal: total })
	}

	let generated = 0
	for (const [slotPosition, slot] of runnable.entries()) {
		ctx.signal.throwIfAborted()
		// 每张图参考在生成时现取：创作者中途删参考图时，下一张立刻按
		// 最新列表挑（契约 §3：分析中也可删，运行中的步骤读到最新列表）。
		const current = await ctx.store.get(ctx.styleId)
		const picked = pickStyleReferences(
			current.references,
			slot.assetType,
			slot.figure,
		)
		if (!picked.length) {
			// 跑到一半该类参考被删光：与开工时的跳过同语义——跳过并在
			// 进度里说明，步骤照样完成剩下的槽位。
			ctx.progress({
				detail: `生成样本（${slot.label}没有可用的彩色原图参考，跳过）`,
				imagesDone: generated,
				imagesTotal: total,
			})
			continue
		}
		const refs = await readReferencePngs(ctx, picked)
		const prompt = compileStylePrompt({
			kind: slot.kind,
			description: slot.description,
			style: styleText,
			referenceCount: refs.length,
			characters: slot.character
				? [
						sampleCharacter(
							slot.character.name,
							slot.character.anchorFeatures,
							slot.character.keyColors,
						),
					]
				: [],
			slots: slot.slots,
		})
		ctx.progress({
			detail: `生成样本：${slot.label}`,
			imagesDone: generated,
			imagesTotal: total,
		})
		ctx.signal.throwIfAborted()
		const result = await render(
			prompt,
			refs,
			sampleSize(slot.portrait),
			slot.transparent,
		)
		if ('error' in result) {
			// 取消是中断不是失败：signal 中止后渲染句柄返回 cancelled，
			// 抛 AbortError 让 runner 把步落回 pending 而不是 failed。
			if (result.error.code === 'cancelled') ctx.signal.throwIfAborted()
			// 底层 provider 原文不进给创作者看的摘要：按槽位中文名指代，
			// 原文落 details（界面 Details 折叠展示）。
			throw new StyleStepError(
				`生成样本「${slot.label}」失败，点重试可以只补没画出来的`,
				[
					{
						index: slotPosition + 1,
						unit: `样本·${slot.label}`,
						message: result.error.message,
					},
				],
			)
		}
		const webp = await toLosslessWebp(result.bytes)
		const refId = randomUUID().replaceAll('-', '').slice(0, 12)
		const file = `samples/${refId}.webp`
		const path = join(ctx.store.styleDir(ctx.styleId), file)
		await mkdir(dirname(path)).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
		})
		await writeFile(path, webp)
		try {
			await ctx.store.update(ctx.styleId, (draft) => {
				draft.references.push({
					id: refId,
					file,
					assetType: slot.assetType,
					...(slot.tags ? { tags: { ...slot.tags } } : {}),
					color: 'color',
					origin: 'sample',
					classificationEdited: false,
					slot: slot.key,
					sampleStatus: 'pending',
				})
			})
		} catch (error) {
			await rm(path, { force: true })
			throw error
		}
		// 已完成的付费生成先落盘（上面的写文件 + 条目），再响应中断——
		// 中断丢弃已付费的字节会在重跑时重复烧钱；abort 打断在飞请求由
		// render 句柄的 signal 负责，这里保住的是「打断前已经画完」的图。
		ctx.signal.throwIfAborted()
		generated += 1
		ctx.progress({
			detail: `生成样本：${slot.label}`,
			imagesDone: generated,
			imagesTotal: total,
		})
	}
	await ctx.store.update(ctx.styleId, (draft) => {
		draft.steps.samples = { state: 'done' }
	})
}
