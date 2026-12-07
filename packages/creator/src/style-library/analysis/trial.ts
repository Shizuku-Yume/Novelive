import { access, mkdir, writeFile } from 'node:fs/promises'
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
} from './steps'

/**
 * 第 4 步：试画。固定的一男一女测试角色（林夏/高岩，prompts/style.trial.md
 * 与 research 第 9 轮实测 `.workflow/evidence/visual-direction/preset-r9/`
 * 是同一对，出图可以直接和第 9 轮验收图对比），用生效画风描述加同性别
 * 原图参考各画一张立绘，创作者凭这一对图判断画风能不能画出他要的效果。
 * 与第 9 轮不同的只有姿势与光线：试画固定中性站姿、表情中性、均匀
 * 光线——比的是画风不是表演。
 *
 * 版本号取 max(trials[].version, style.version) + 1：分析流程首跑是 v1；
 * confirmTrial 入库后 style.version 与最后一张试画齐平，重画自然 +1。
 * 两张都落盘才把 trials 记录与 trial 步的 done 在一次 store.update 里
 * 写入——断点粒度是整张试画：记录已存在 = 完成（幂等跳过）；只有
 * 一张落盘就中断的，重跑覆盖重画。
 */

type TrialFigure = {
	gender: 'male' | 'female'
	name: string
	hair: string
	hairColors: string
	eyes: string
	eyeColors: string
	costume: string
	costumeColors: string
}

const trialFigures: readonly TrialFigure[] = [
	{
		gender: 'female',
		name: '林夏',
		hair: '黑色长发扎成高马尾，额前有几缕碎发',
		hairColors: '黑色',
		eyes: '天蓝色眼睛，眉毛浓而上扬，身材修长结实',
		eyeColors: '天蓝色',
		costume: '白色短袖运动 T 恤和藏青色运动短裤，手腕上戴着橙色护腕',
		costumeColors: '白色 T 恤、藏青短裤、橙色护腕',
	},
	{
		gender: 'male',
		name: '高岩',
		hair: '金色短发全部向后梳，鬓角剃短',
		hairColors: '金色',
		eyes: '红色眼睛，眉骨高、下颌方正，身材高大魁梧',
		eyeColors: '红色',
		costume: '黑色皮夹克敞开着，里面是白色 T 恤和蓝色牛仔裤',
		costumeColors: '黑色皮夹克、白色 T 恤、蓝色牛仔裤',
	},
]

async function drawTrial(
	ctx: StepContext,
	render: NonNullable<StepContext['render']>,
	styleText: string,
	version: number,
	figure: TrialFigure,
	index: number,
	total: number,
): Promise<void> {
	// 参考在画每张图时现取：创作者中途删参考图时按最新列表挑。
	const current = await ctx.store.get(ctx.styleId)
	const picked = pickStyleReferences(current.references, 'sprite', {
		gender: figure.gender,
	})
	if (!picked.length)
		throw new Error(
			`没有可用的彩色立绘原图参考，试画${figure.gender === 'female' ? '女性' : '男性'}测试角色失败`,
		)
	const refs = await readReferencePngs(ctx, picked)
	const prompt = compileStylePrompt({
		kind: 'character',
		// 主体句只写一次：compileImagePrompt 的内容段全部来自 slots
		// （description 不进 character 的最终提示词），主体句放在
		// slots.subject；description 是任务简报，不进提示词。
		description: `${figure.name}的立绘。`,
		style: styleText,
		referenceCount: refs.length,
		characters: [
			sampleCharacter(figure.name, [figure.hair, figure.eyes], {
				hair: figure.hairColors,
				eyes: figure.eyeColors,
				clothing: figure.costumeColors,
			}),
		],
		slots: {
			subject: `${figure.name}穿着${figure.costume}。`,
			pose: '自然站立，双手垂在身侧，面向观者，表情中性。',
			camera: '',
			lighting: '均匀中性光，适合放在任何背景上，没有方向性强的投影。',
			mood: '平静、中性。',
		},
	})
	ctx.progress({
		detail: `试画：${figure.name}`,
		imagesDone: index,
		imagesTotal: total,
	})
	ctx.signal.throwIfAborted()
	const result = await render(prompt, refs, sampleSize(true), true)
	if ('error' in result) {
		// 取消是中断不是失败：signal 中止后渲染句柄返回 cancelled，
		// 抛 AbortError 让 runner/命令层把步落回 pending 而不是 failed。
		if (result.error.code === 'cancelled') ctx.signal.throwIfAborted()
		// 底层 provider 原文不进给创作者看的摘要：按测试角色指代，
		// 原文落 details（界面 Details 折叠展示）。
		throw new StyleStepError(
			`试画${figure.gender === 'female' ? '女性' : '男性'}测试角色（${figure.name}）失败，点重试可以只补没画出来的`,
			[
				{
					index: index + 1,
					unit: `试画·${figure.gender === 'female' ? '女性' : '男性'}测试角色（${figure.name}）`,
					message: result.error.message,
				},
			],
		)
	}
	const webp = await toLosslessWebp(result.bytes)
	const path = join(
		ctx.store.styleDir(ctx.styleId),
		`trials/v${version}-${figure.gender}.webp`,
	)
	await mkdir(dirname(path)).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	})
	await writeFile(path, webp)
	// 已完成的付费生成先落盘，再响应中断——文件按版本号命名、trials
	// 记录按版本幂等，中断在这里浮出时重跑能直接补写记录而不重画。
	ctx.signal.throwIfAborted()
	ctx.progress({
		detail: `试画：${figure.name}`,
		imagesDone: index + 1,
		imagesTotal: total,
	})
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path)
		return true
	} catch {
		return false
	}
}

async function run(ctx: StepContext): Promise<void> {
	if (!ctx.render) renderUnavailable()
	const render = ctx.render
	const style = await ctx.store.get(ctx.styleId)
	const styleText = effectiveDescription(style)
	if (!styleText.trim())
		throw new Error('还没有画风描述，先让前两步跑出画风描述再试画')
	const record = (version: number) => ({
		male: `trials/v${version}-male.webp`,
		female: `trials/v${version}-female.webp`,
	})
	// 断点粒度是版本：最大已知版本（入库版本与历史试画记录）的下一个
	// 是候选版本——但候选版本的两张文件可能已在盘上而记录没写成
	// （中断恰好落在第二张文件写盘与 trials 记录之间），此时直接补写
	// 记录复用现有文件，不重画——重画已付费的两张图是双重烧钱。
	// 文件只在记录缺失时复用：有记录的版本是画完确认的，版本号继续
	// 往前走（confirmTrial 后重画自然进入下一版）。
	const base = Math.max(
		style.version,
		...style.trials.map((trial) => trial.version),
		0,
	)
	const version = base + 1
	const dir = ctx.store.styleDir(ctx.styleId)
	if (
		(await fileExists(join(dir, record(version).male))) &&
		(await fileExists(join(dir, record(version).female)))
	) {
		await ctx.store.update(ctx.styleId, (draft) => {
			if (!draft.trials.some((trial) => trial.version === version))
				draft.trials.push({ version, ...record(version), at: Date.now() })
			draft.steps.trial = { state: 'done' }
		})
		return
	}
	// 候选版本文件不全（或不存在）：重画同版本文件——文件按版本号
	// 命名，重写天然覆盖上一次中断留下的孤儿半成品，保持「一个版本
	// 一份记录对两张文件」的幂等形状。
	const total = trialFigures.length
	ctx.progress({ detail: '试画', imagesDone: 0, imagesTotal: total })
	for (const [index, figure] of trialFigures.entries()) {
		ctx.signal.throwIfAborted()
		await drawTrial(ctx, render, styleText, version, figure, index, total)
	}
	await ctx.store.update(ctx.styleId, (draft) => {
		if (!draft.trials.some((trial) => trial.version === version))
			draft.trials.push({ version, ...record(version), at: Date.now() })
		draft.steps.trial = { state: 'done' }
	})
}

/**
 * 分析流水线第 4 步入口与「重画试画」命令入口：同一个实现——两者的
 * 语义都是用当前生效描述按下一版本号画一男一女；命令层对生成描述的
 * 附带修改在调 redrawTrial 之前已经落库，effectiveDescription 自然读到。
 */
export async function runTrial(ctx: StepContext): Promise<void> {
	return run(ctx)
}

export async function redrawTrial(ctx: StepContext): Promise<void> {
	return run(ctx)
}
