import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { arr, bool, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import {
	AgentRunError,
	pool,
	type RunResult,
	runStructured,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import type { TextConnection } from '../../models/text/index.js'
import { SpendBudgetError } from '../../usage/spend.js'
import {
	type StepContext,
	type StyleFigure,
	type StyleReferenceRecord,
	StyleStepError,
	type StyleStepFailureDetail,
} from '../types.js'
import {
	prepareVisionImage,
	totalsToUsage,
	usageCapture,
	visionAgentContext,
} from './vision.js'

/**
 * 人物标签（性别、年龄段，仅有人物时）、彩色还是黑白。黑白图（mono）不作
 * 画风参考（导出给作品时排除，样本生成也不参与），但仍留在库里。
 *
 * 断点粒度是单张图：每张判完立刻经 store.update 落盘并打 `classified` 标记，
 * 中断或失败的重跑只补没标记的图；`classificationEdited` 的条目永不覆盖。
 * 全部判完才把 classify 步记 done——状态的读写都在 store.update 的串行链里，
 * 不需要额外的合并写。
 *
 * 单张失败不炸整批：失败的图收进结构化 details（1-based 上传序号 +
 * 条目 id 指代，底层原文只留在这里供界面 Details 折叠展示），其余图
 * 照常判完；步末有失败时抛 StyleStepError——message 是简短中文摘要
 * （「N / total 张参考图分类失败」），绝不内嵌内部存储路径
 * （originals/<sha>.png）与底层 provider 原文（契约 §2，D-06）。
 */

const classifyOutput = obj({
	assetType: oneOf(['sprite', 'scene', 'cg'] as const),
	colorMode: oneOf(['color', 'mono'] as const),
	cleanSprite: bool(),
	hasPerson: bool(),
	gender: opt(oneOf(['male', 'female'] as const)),
	age: opt(oneOf(['child', 'teen', 'adult', 'elder'] as const)),
	characters: arr(
		obj({
			locator: str({ minLength: 1 }),
			gender: oneOf(['male', 'female'] as const),
			age: oneOf(['child', 'teen', 'adult', 'elder'] as const),
		}),
	),
	reason: str({ minLength: 1 }),
})

type Classification = {
	assetType: 'sprite' | 'scene' | 'cg'
	colorMode: 'color' | 'mono'
	cleanSprite: boolean
	hasPerson: boolean
	gender?: 'male' | 'female'
	age?: 'child' | 'teen' | 'adult' | 'elder'
	characters: StyleFigure[]
	reason: string
}
type ClassifyInput = {
	/** sha256 of the image bytes: pins the picture into the input hash. */
	imageHash: string
	fileName: string
}

const classifyPrompt = loadPrompt('style.classify')

async function classifyOne(
	ctx: StepContext,
	connection: TextConnection,
	reference: StyleReferenceRecord,
): Promise<void> {
	// 用量按图归属：每张图独立的 capture 与内核上下文，并发 lanes 互不相串。
	const capture = usageCapture()
	const agentCtx = visionAgentContext(connection, ctx.signal, capture.events)
	const path = ctx.store.referenceFilePath(ctx.styleId, reference.file)
	const rawBytes = await readFile(path)
	const prepared = await prepareVisionImage(rawBytes, reference.file)
	const input: ClassifyInput = {
		imageHash: createHash('sha256').update(prepared.bytes).digest('hex'),
		fileName: reference.file,
	}
	const result: RunResult<Classification> = await runStructured(
		{
			prompt: classifyPrompt.ref,
			role: 'visual',
			cache: 'long',
			finishTool: {
				name: 'submit_classification',
				description:
					'Submit the classification verdict for this reference image. Submit exactly once.',
			},
			system: () => [{ title: 'role', body: classifyPrompt.render({}) }],
			context: () => [
				{
					type: 'text' as const,
					text: '判定这张参考图，通过 submit_classification 提交。',
				},
				{
					type: 'image' as const,
					mimeType: prepared.mimeType,
					data: prepared.bytes.toString('base64'),
				},
			],
			task: () =>
				'Classify the reference image and submit the verdict through the submit_classification tool.',
			tools: [],
			output: classifyOutput,
			verifierVersion: '2',
			budget: { turns: 2, softAt: 1 },
			onExhausted: 'escalate',
			scope: {
				stage: 'style-library-classify',
				key: `style-library-classify:${ctx.styleId}:${reference.id}`,
			},
		},
		input,
		agentCtx,
	)
	if (result.status === 'escalated')
		throw new Error(`分类模型没有给出判定：${result.reason}`)
	if (result.status === 'policy_blocked') throw new Error('分类被内容策略拦截')
	// 用量每张图记一行：即使后面的落盘失败，已花的钱也不丢。
	ctx.recordUsage.text(
		connection.model,
		totalsToUsage(capture.totals, agentCtx.model),
		agentCtx.model,
	)
	const value = result.value
	const cleanSprite = value.assetType === 'sprite' && value.cleanSprite
	const figures = cleanSprite ? [] : value.characters.slice(0, 3)
	const main = figures[0]
	// tags 与主人物（characters[0]）保持一致；cleanSprite 为 true 时
	// characters 为空，此时由 hasPerson/gender/age 给出立绘人物标签。
	const gender = main?.gender ?? (value.hasPerson ? value.gender : undefined)
	const age = main?.age ?? (value.hasPerson ? value.age : undefined)
	await ctx.store.update(ctx.styleId, (style) => {
		const entry = style.references.find(
			(candidate) => candidate.id === reference.id,
		)
		if (!entry || entry.classificationEdited) return
		entry.assetType = value.assetType
		if (gender !== undefined || age !== undefined) {
			entry.tags = {
				...(gender !== undefined ? { gender } : {}),
				...(age !== undefined ? { age } : {}),
			}
		} else {
			delete entry.tags
		}
		entry.color = value.colorMode
		entry.cleanSprite = cleanSprite
		if (figures.length) entry.figures = figures
		else delete entry.figures
		entry.classified = true
	})
}
export async function runClassify(ctx: StepContext): Promise<void> {
	if (!ctx.vision) throw new Error('视觉模型未配置，无法分类参考图')
	const vision = ctx.vision
	const lanes = pool(3)
	const failures: StyleStepFailureDetail[] = []
	const attempted = new Set<string>()
	let done = 0
	let total = 0

	for (;;) {
		const style = await ctx.store.get(ctx.styleId)
		const originals = style.references.filter(
			(reference) => reference.origin === 'original',
		)
		total = originals.length
		const pending = originals.filter(
			(reference) =>
				reference.classified !== true &&
				!reference.classificationEdited &&
				!attempted.has(reference.id),
		)
		done = originals.filter(
			(reference) =>
				reference.classified === true || reference.classificationEdited,
		).length
		if (attempted.size === 0) {
			ctx.progress({
				detail: '分类参考图',
				imagesDone: done,
				imagesTotal: total,
			})
		}
		if (!pending.length) break
		const ordinalOf = new Map(
			originals.map(
				(reference, position) => [reference.id, position + 1] as const,
			),
		)
		await Promise.all(
			pending.map((reference) => {
				attempted.add(reference.id)
				return lanes.run(async () => {
					ctx.signal.throwIfAborted()
					try {
						await classifyOne(ctx, vision, reference)
					} catch (error) {
						// 取消与用量拒绝是整批的硬停止，不是单张的分类结果：
						// 中断按 pending 处理（runner 负责），不记失败。
						if (error instanceof AgentRunError && error.kind === 'cancelled')
							throw error
						for (
							let current: unknown = error;
							current instanceof Error;
							current = current.cause
						)
							if (current instanceof SpendBudgetError) throw current
						ctx.signal.throwIfAborted()
						const index = ordinalOf.get(reference.id)
						if (index === undefined)
							throw new Error('分类失败的参考图不在原图列表里')
						failures.push({
							index,
							referenceId: reference.id,
							message: error instanceof Error ? error.message : String(error),
						})
						return
					}
					done += 1
					ctx.progress({
						detail: '分类参考图',
						imagesDone: done,
						imagesTotal: total,
					})
				})
			}),
		)
	}
	if (failures.length)
		throw new StyleStepError(
			`${failures.length} / ${total} 张参考图分类失败，点重试可以只补没分类的`,
			failures,
		)
	await ctx.store.update(ctx.styleId, (style) => {
		style.steps.classify = { state: 'done' }
	})
}
