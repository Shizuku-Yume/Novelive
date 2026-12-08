import { createHash, randomUUID } from 'node:crypto'
import {
	access,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { arr, bool, obj, oneOf, str } from '@earendil-works/pi-schema'
import {
	AgentRunError,
	type RunResult,
	runStructured,
} from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import type { TextConnection } from '../../models/text/index.js'
import { spriteMargins } from '../../pipeline/art/prompt'
import { SpendBudgetError } from '../../usage/spend.js'
import { effectiveDescription } from '../store'
import {
	type StepContext,
	type StyleFigure,
	type StyleFillDesign,
	type StyleReferenceRecord,
	StyleStepError,
} from '../types'
import {
	compileStylePrompt,
	pickFillStyleReferences,
	readReferencePngs,
	renderUnavailable,
	sampleCharacter,
	sampleSize,
	toLosslessWebp,
	usableOriginals,
} from './steps'
import {
	prepareVisionImage,
	totalsToUsage,
	usageCapture,
	visionAgentContext,
} from './vision'

/**
 * 第 3 步：样本生成（原图直用 / 立绘化与 16:9 转换 / 缺性别补画）。
 *
 * 1. 干净彩色立绘原图（cleanSprite）：直接无损转 webp 拷成样本（sampleSource: 'original'），
 *    零模型调用。
 * 2. 非干净立绘的彩色立绘/CG 原图里列出的主要人物（按原图轮流取主人物优先，
 *    上限 12 张）：用 r3 转换提示词重画成站姿透明立绘，视觉模型铺白底对照原图
 *    审核（style.review-convert）；不通过时附带审核意见重画 1 次，二次不通过则
 *    放弃该张并在进度说明里提示（不失败整步）。
 * 3. 彩色场景原图（上限 4 张）重画为 16:9 无人空背景；彩色 CG 原图（上限 4 张）
 *    重画为 16:9 完整插画；均由视觉模型（style.review-scene）对照原图审核，
 *    同样最多重画 1 次。
 * 4. 补画：统计全部非弃用立绘样本的男女张数，目标总数 ≥ 6 且男女各 ≥ 3。
 *    不足且存在彩色原图时，一次视觉调用按缺的年龄段（先 teen/adult 后 child/elder）
 *    设计新角色并落盘（fillDesigns 断点复用），经 compileStylePrompt 画成样本
 *    （sampleSource: 'fill'）。
 */

const maxConvertedSprites = 12
const maxConvertedScenes = 4
const maxConvertedCgs = 4
const targetSpritePerGender = 3
const maxFillDesignReferences = 8

type AgeBand = 'child' | 'teen' | 'adult' | 'elder'
type Gender = 'male' | 'female'

const primaryAgeBands: readonly AgeBand[] = ['teen', 'adult']
const secondaryAgeBands: readonly AgeBand[] = ['child', 'elder']

const ageLabels: Record<AgeBand, string> = {
	child: '儿童',
	teen: '少年',
	adult: '成年',
	elder: '年长',
}

const genderLabels: Record<Gender, string> = {
	female: '女性',
	male: '男性',
}

// 复用与 compileImagePrompt 同一句中性均匀光线要求，避免把环境光带进立绘样本。
const spriteConversionLighting =
	'Light the character with even, neutral light from the front, with no strong directional shadows or colored cast, so the sprite sits naturally on any background.'

export function convertSpritePrompt(
	locator: string,
	retryNote?: string,
): string {
	const base = `Image 1 is the source illustration. Redraw ${locator} from Image 1 as a standing character sprite of the same character. Keep the character exactly as in Image 1: face, hairstyle, hair and eye color, outfit, accessories and every design detail, including small ornaments, lace, trims and patterns; draw any part of the outfit that Image 1 hides so it matches the visible parts. Keep the drawing exactly as in Image 1: line weight and line color, coloring, shading, highlights, the way eyes and hair are rendered, color saturation and level of detail. Do not simplify, restyle or redesign anything. The character stands on their own feet in a natural standing pose facing the viewer: remove the chair, furniture, wall or anything else the character sits on, kneels on or leans against, every object the character holds, and the whole scene around the character. ${spriteConversionLighting} Center the character from the top of the head to above the knees, with the legs cut by the bottom edge above the knees. ${spriteMargins} Use a transparent background without a floor or shadow. Match semitransparent edges to adjacent clothing or skin.`
	return retryNote
		? `${base} Fix these issues from the previous attempt: ${retryNote}`
		: base
}

export function convertScenePrompt(retryNote?: string): string {
	const base =
		'Image 1 is the source background illustration. Redraw the exact same place from Image 1 as a 16:9 empty background. Keep the location, architecture, furniture, props, time of day, weather, lighting, color palette and composition from Image 1, extending the surroundings naturally to the left and right edges if needed to fill the 16:9 canvas. Keep the drawing exactly as in Image 1: line weight and line color, coloring, shading, brushwork, perspective and level of detail. Do not simplify, restyle or redesign anything. Remove all people and characters from the scene, filling in what is behind them naturally.'
	return retryNote
		? `${base} Fix these issues from the previous attempt: ${retryNote}`
		: base
}

export function convertCgPrompt(retryNote?: string): string {
	const base =
		'Image 1 is the source illustration. Redraw the exact same picture from Image 1 as a 16:9 full scene illustration. Keep every character (face, hairstyle, outfit, pose, expression), object, background, lighting, color palette and overall composition from Image 1, extending the surroundings naturally to the left and right edges if needed to fill the 16:9 canvas. Keep the drawing exactly as in Image 1: line weight and line color, coloring, shading, highlights, brushwork and level of detail. Do not simplify, restyle or redesign anything.'
	return retryNote
		? `${base} Fix these issues from the previous attempt: ${retryNote}`
		: base
}

type PassThroughUnit = {
	kind: 'passthrough'
	key: string
	source: StyleReferenceRecord
	label: string
}

type ConversionUnit =
	| {
			kind: 'convert-sprite'
			key: string
			source: StyleReferenceRecord
			figure: StyleFigure
			label: string
	  }
	| {
			kind: 'convert-scene'
			key: string
			source: StyleReferenceRecord
			label: string
	  }
	| {
			kind: 'convert-cg'
			key: string
			source: StyleReferenceRecord
			label: string
	  }

function effectiveFigures(ref: StyleReferenceRecord): StyleFigure[] {
	if (ref.figures?.length) return ref.figures
	// 创作者把误判的干净立绘/场景手动改成 CG 或非干净立绘时，分类阶段原本
	// 没保留 figures 列表：补出主人物转换条目，确保插画仍会转成站姿立绘。
	if (
		ref.classificationEdited &&
		(ref.assetType === 'cg' || (ref.assetType === 'sprite' && !ref.cleanSprite))
	) {
		return [
			{
				locator: 'the main character',
				gender: ref.tags?.gender ?? 'female',
				age: ref.tags?.age ?? 'teen',
			},
		]
	}
	return []
}

function buildPhaseOnePlan(usable: readonly StyleReferenceRecord[]): {
	passThroughs: PassThroughUnit[]
	conversions: ConversionUnit[]
} {
	const passThroughs: PassThroughUnit[] = []
	const spriteSources: {
		source: StyleReferenceRecord
		figures: StyleFigure[]
	}[] = []
	const sceneUnits: ConversionUnit[] = []
	const cgUnits: ConversionUnit[] = []

	for (const ref of usable) {
		if (ref.assetType === 'sprite' && ref.cleanSprite) {
			passThroughs.push({
				kind: 'passthrough',
				key: `orig:${ref.id}`,
				source: ref,
				label: '干净立绘直用',
			})
			continue
		}
		const figures =
			ref.assetType === 'sprite' || ref.assetType === 'cg'
				? effectiveFigures(ref)
				: []
		if (figures.length) {
			spriteSources.push({ source: ref, figures })
		}
		if (ref.assetType === 'scene' && sceneUnits.length < maxConvertedScenes) {
			sceneUnits.push({
				kind: 'convert-scene',
				key: `convert:scene:${ref.id}`,
				source: ref,
				label: `场景重画（${sceneUnits.length + 1}）`,
			})
		} else if (ref.assetType === 'cg' && cgUnits.length < maxConvertedCgs) {
			cgUnits.push({
				kind: 'convert-cg',
				key: `convert:cg:${ref.id}`,
				source: ref,
				label: `CG重画（${cgUnits.length + 1}）`,
			})
		}
	}

	// 轮流抽取各原图中的人物（先取每张第 1 个主人物），总数封顶 12。
	const convertedSprites: ConversionUnit[] = []
	const maxFigures = Math.max(
		0,
		...spriteSources.map((entry) => entry.figures.length),
	)
	for (let fi = 0; fi < maxFigures; fi++) {
		for (const entry of spriteSources) {
			if (convertedSprites.length >= maxConvertedSprites) break
			if (fi >= entry.figures.length) continue
			const figure = entry.figures[fi]
			convertedSprites.push({
				kind: 'convert-sprite',
				key: `convert:sprite:${entry.source.id}:${fi}`,
				source: entry.source,
				figure,
				label: `立绘转换·${genderLabels[figure.gender]}（${convertedSprites.length + 1}）`,
			})
		}
		if (convertedSprites.length >= maxConvertedSprites) break
	}

	return {
		passThroughs,
		conversions: [...convertedSprites, ...sceneUnits, ...cgUnits],
	}
}

const reviewOutput = obj({
	pass: bool(),
	issues: arr(str({ minLength: 1 })),
})

type ReviewVerdict = {
	pass: boolean
	issues: string[]
}

const reviewConvertPrompt = loadPrompt('style.review-convert')
const reviewScenePrompt = loadPrompt('style.review-scene')

function propagateHardStop(error: unknown, signal: AbortSignal): never {
	if (error instanceof AgentRunError && error.kind === 'cancelled') throw error
	for (
		let current: unknown = error;
		current instanceof Error;
		current = current.cause
	) {
		if (current instanceof SpendBudgetError) throw current
	}
	signal.throwIfAborted()
	throw error
}

async function reviewConversion(
	ctx: StepContext,
	connection: TextConnection,
	kind: ConversionUnit['kind'],
	source: { mimeType: string; bytes: Buffer },
	candidate: { mimeType: string; bytes: Buffer },
	unitKey: string,
	attempt: number,
): Promise<ReviewVerdict> {
	const capture = usageCapture()
	const agentCtx = visionAgentContext(connection, ctx.signal, capture.events)
	const promptAsset =
		kind === 'convert-sprite' ? reviewConvertPrompt : reviewScenePrompt
	const promptVars =
		kind === 'convert-sprite'
			? ({} as Record<string, string>)
			: { kind: kind === 'convert-scene' ? 'scene' : 'cg' }
	const sourceHash = createHash('sha256').update(source.bytes).digest('hex')
	const candidateHash = createHash('sha256')
		.update(candidate.bytes)
		.digest('hex')

	let result: RunResult<ReviewVerdict>
	try {
		result = await runStructured(
			{
				prompt: promptAsset.ref,
				role: 'visual',
				cache: 'long',
				finishTool: {
					name: 'submit_sample_review',
					description:
						'Submit the pass/fail review verdict for the converted sample against the source image. Submit exactly once.',
				},
				system: () => [{ title: 'role', body: promptAsset.render(promptVars) }],
				context: () => [
					{
						type: 'text' as const,
						text: '图 A 是原图，图 B 是转换结果。对比图 A 和图 B，通过 submit_sample_review 提交审核结果。',
					},
					{ type: 'text' as const, text: '图 A：' },
					{
						type: 'image' as const,
						mimeType: source.mimeType,
						data: source.bytes.toString('base64'),
					},
					{ type: 'text' as const, text: '图 B：' },
					{
						type: 'image' as const,
						mimeType: candidate.mimeType,
						data: candidate.bytes.toString('base64'),
					},
				],
				task: () =>
					'Compare Image B against Image A and submit the review verdict via submit_sample_review.',
				tools: [],
				output: reviewOutput,
				verifierVersion: '1',
				budget: { turns: 2, softAt: 1 },
				onExhausted: 'escalate',
				scope: {
					stage: 'style-library-sample-review',
					key: `style-library-sample-review:${ctx.styleId}:${unitKey}:${attempt}`,
				},
			},
			{ kind, sourceHash, candidateHash, attempt },
			agentCtx,
		)
	} catch (error) {
		propagateHardStop(error, ctx.signal)
	}
	if (result.status === 'escalated')
		throw new Error(`样本审核模型没有给出判定：${result.reason}`)
	if (result.status === 'policy_blocked')
		throw new Error('样本审核被内容策略拦截')
	ctx.recordUsage.text(
		connection.model,
		totalsToUsage(capture.totals, agentCtx.model),
		agentCtx.model,
	)
	return result.value
}

const fillDesignOutput = obj({
	characters: arr(
		obj({
			name: str({ minLength: 1 }),
			gender: oneOf(['male', 'female'] as const),
			age: oneOf(['child', 'teen', 'adult', 'elder'] as const),
			hair: str({ minLength: 1 }),
			eyes: str({ minLength: 1 }),
			build: str({ minLength: 1 }),
			costume: str({ minLength: 1 }),
			colors: obj({
				hair: str({ minLength: 1 }),
				eyes: str({ minLength: 1 }),
				clothing: str({ minLength: 1 }),
			}),
		}),
	),
})

type FillDesignPayload = {
	characters: Omit<StyleFillDesign, 'key'>[]
}

const fillDesignPrompt = loadPrompt('style.fill-design')

function pickMissingAges(presentAges: Set<AgeBand>, count: number): AgeBand[] {
	const missingPrimary = primaryAgeBands.filter((age) => !presentAges.has(age))
	const missingSecondary = secondaryAgeBands.filter(
		(age) => !presentAges.has(age),
	)
	const ordered: AgeBand[] = [...missingPrimary, ...missingSecondary]
	let cycleIndex = 0
	while (ordered.length < count) {
		ordered.push(primaryAgeBands[cycleIndex % primaryAgeBands.length])
		cycleIndex += 1
	}
	return ordered.slice(0, count)
}

function selectFillDesignReferences(
	usable: readonly StyleReferenceRecord[],
): StyleReferenceRecord[] {
	const characterOriginals = usable.filter(
		(ref) => ref.assetType === 'sprite' || ref.assetType === 'cg',
	)
	const sceneOriginals = usable.filter((ref) => ref.assetType === 'scene')
	return [...characterOriginals, ...sceneOriginals].slice(
		0,
		maxFillDesignReferences,
	)
}

async function designFillCharacters(
	ctx: StepContext,
	connection: TextConnection,
	usable: readonly StyleReferenceRecord[],
	slots: readonly { key: string; gender: Gender; age: AgeBand }[],
): Promise<StyleFillDesign[]> {
	const refs = selectFillDesignReferences(usable)
	const preparedRefs = await Promise.all(
		refs.map(async (ref) => {
			const path = ctx.store.referenceFilePath(ctx.styleId, ref.file)
			const raw = await readFile(path)
			return prepareVisionImage(raw, ref.file)
		}),
	)
	const refHashes = preparedRefs.map((img) =>
		createHash('sha256').update(img.bytes).digest('hex'),
	)
	const slotSummary = slots
		.map(
			(slot, index) =>
				`${index + 1}. gender=${slot.gender}, age=${slot.age}（${ageLabels[slot.age]}${genderLabels[slot.gender]}）`,
		)
		.join('\n')

	const capture = usageCapture()
	const agentCtx = visionAgentContext(connection, ctx.signal, capture.events)
	let result: RunResult<FillDesignPayload>
	try {
		result = await runStructured(
			{
				prompt: fillDesignPrompt.ref,
				role: 'visual',
				cache: 'long',
				finishTool: {
					name: 'submit_fill_designs',
					description:
						'Submit the designed character sheets matching the requested slots. Submit exactly once.',
				},
				system: () => [{ title: 'role', body: fillDesignPrompt.render({}) }],
				context: () => [
					{
						type: 'text' as const,
						text: `请设计 ${slots.length} 个新角色，按编号与性别、年龄段要求一一对应：\n${slotSummary}\n\n通过 submit_fill_designs 提交。`,
					},
					...preparedRefs.flatMap((img, index) => [
						{ type: 'text' as const, text: `参考图 ${index + 1}：` },
						{
							type: 'image' as const,
							mimeType: img.mimeType,
							data: img.bytes.toString('base64'),
						},
					]),
				],
				task: () =>
					'Design the requested new characters consistent with the reference style and submit via submit_fill_designs.',
				tools: [],
				output: fillDesignOutput,
				verifierVersion: '1',
				budget: { turns: 2, softAt: 1 },
				onExhausted: 'escalate',
				scope: {
					stage: 'style-library-fill-design',
					key: `style-library-fill-design:${ctx.styleId}`,
				},
			},
			{ slots, refHashes },
			agentCtx,
		)
	} catch (error) {
		propagateHardStop(error, ctx.signal)
	}
	if (result.status === 'escalated')
		throw new Error(`补画角色设计模型没有给出结果：${result.reason}`)
	if (result.status === 'policy_blocked')
		throw new Error('补画角色设计被内容策略拦截')
	ctx.recordUsage.text(
		connection.model,
		totalsToUsage(capture.totals, agentCtx.model),
		agentCtx.model,
	)

	const designed = result.value.characters
	if (designed.length < slots.length) {
		throw new Error(
			`补画角色设计数量不足：需要 ${slots.length} 个，模型返回 ${designed.length} 个`,
		)
	}
	return slots.map((slot, index) => ({
		...designed[index],
		key: slot.key,
		gender: slot.gender,
		age: slot.age,
	}))
}

type SampleMetadata = {
	assetType: 'sprite' | 'scene' | 'cg'
	tags?: { gender?: Gender; age?: AgeBand }
	slot: string
	sampleSource: 'original' | 'converted' | 'fill'
	sourceReferenceId?: string
}

function slotRefId(slot: string): string {
	return createHash('sha256').update(slot).digest('hex').slice(0, 12)
}

function pendingConversionPath(
	styleDir: string,
	slot: string,
	attempt: 1 | 2,
): string {
	return join(styleDir, 'samples', `pending-${slotRefId(slot)}-${attempt}.img`)
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path)
		return true
	} catch {
		return false
	}
}

async function writeAtomicFile(
	target: string,
	bytes: Uint8Array,
): Promise<void> {
	const samplesDir = join(target, '..')
	await mkdir(samplesDir).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	})
	const temporary = `${target}.tmp-${randomUUID()}`
	try {
		await writeFile(temporary, bytes, { flag: 'wx', flush: true })
		await rename(temporary, target)
	} catch (error) {
		await rm(temporary, { force: true })
		throw error
	}
}

async function cleanupTempSampleFiles(styleDir: string): Promise<void> {
	const samplesDir = join(styleDir, 'samples')
	let entries: string[]
	try {
		entries = await readdir(samplesDir)
	} catch {
		return
	}
	for (const name of entries) {
		if (name.includes('.tmp-')) {
			await rm(join(samplesDir, name), { force: true })
		}
	}
}

async function cleanupPendingConversionFiles(
	styleDir: string,
	slot: string,
): Promise<void> {
	await rm(pendingConversionPath(styleDir, slot, 1), { force: true })
	await rm(pendingConversionPath(styleDir, slot, 2), { force: true })
}

function pushSampleRecord(
	draft: {
		references: StyleReferenceRecord[]
		conversionPending?: { slot: string; issues: string[] }[]
	},
	refId: string,
	file: string,
	metadata: SampleMetadata,
): void {
	const already = draft.references.some(
		(ref) =>
			ref.origin === 'sample' &&
			ref.slot === metadata.slot &&
			ref.sampleStatus !== 'discarded',
	)
	if (!already) {
		draft.references.push({
			id: refId,
			file,
			assetType: metadata.assetType,
			...(metadata.tags ? { tags: { ...metadata.tags } } : {}),
			color: 'color',
			origin: 'sample',
			classificationEdited: false,
			slot: metadata.slot,
			sampleStatus: 'pending',
			sampleSource: metadata.sampleSource,
			...(metadata.sourceReferenceId
				? { sourceReferenceId: metadata.sourceReferenceId }
				: {}),
		})
	}
	if (draft.conversionPending?.length) {
		draft.conversionPending = draft.conversionPending.filter(
			(entry) => entry.slot !== metadata.slot,
		)
	}
}

async function tryAdoptExistingSample(
	ctx: StepContext,
	metadata: SampleMetadata,
): Promise<boolean> {
	const refId = slotRefId(metadata.slot)
	const file = `samples/${refId}.webp`
	const path = join(ctx.store.styleDir(ctx.styleId), file)
	if (!(await fileExists(path))) return false
	await ctx.store.update(ctx.styleId, (draft) => {
		pushSampleRecord(draft, refId, file, metadata)
	})
	await cleanupPendingConversionFiles(
		ctx.store.styleDir(ctx.styleId),
		metadata.slot,
	)
	return true
}

async function persistSample(
	ctx: StepContext,
	bytes: Buffer,
	metadata: SampleMetadata,
): Promise<void> {
	const webp = await toLosslessWebp(bytes)
	const current = await ctx.store.get(ctx.styleId)
	const candidateId = slotRefId(metadata.slot)
	const idTaken = current.references.some(
		(ref) => ref.id === candidateId && ref.slot !== metadata.slot,
	)
	const refId = idTaken
		? randomUUID().replaceAll('-', '').slice(0, 12)
		: candidateId
	const file = `samples/${refId}.webp`
	const path = join(ctx.store.styleDir(ctx.styleId), file)
	await writeAtomicFile(path, webp)
	try {
		await ctx.store.update(ctx.styleId, (draft) => {
			pushSampleRecord(draft, refId, file, metadata)
		})
	} catch (error) {
		await rm(path, { force: true })
		throw error
	}
}

export async function runSamples(ctx: StepContext): Promise<void> {
	if (!ctx.render) renderUnavailable()
	const render = ctx.render
	const styleDir = ctx.store.styleDir(ctx.styleId)
	await cleanupTempSampleFiles(styleDir)
	const style = await ctx.store.get(ctx.styleId)
	const styleText = effectiveDescription(style)
	if (!styleText.trim())
		throw new Error('还没有画风描述，先让前两步跑出画风描述再生成样本')
	const usable = usableOriginals(style.references)
	if (!usable.length) throw new Error('没有可用的彩色原图参考，无法生成样本')

	const existingSlots = new Set(
		style.references.flatMap((reference) =>
			reference.origin === 'sample' &&
			reference.slot &&
			reference.sampleStatus !== 'discarded'
				? [reference.slot]
				: [],
		),
	)
	const droppedSlots = new Set(style.droppedSampleSlots ?? [])

	const plan = buildPhaseOnePlan(usable)
	const pendingPassThroughs = plan.passThroughs.filter(
		(unit) => !existingSlots.has(unit.key),
	)
	const pendingConversions = plan.conversions.filter(
		(unit) => !existingSlots.has(unit.key) && !droppedSlots.has(unit.key),
	)

	if (pendingConversions.length && !ctx.vision)
		throw new Error('视觉模型未配置，无法审核转换样本')

	let done = 0
	let total = pendingPassThroughs.length + pendingConversions.length
	ctx.progress({ detail: '准备生成样本', imagesDone: 0, imagesTotal: total })

	// 1. 干净立绘原图直用（无模型调用）。
	for (const unit of pendingPassThroughs) {
		ctx.signal.throwIfAborted()
		const metadata: SampleMetadata = {
			assetType: 'sprite',
			...(unit.source.tags ? { tags: unit.source.tags } : {}),
			slot: unit.key,
			sampleSource: 'original',
			sourceReferenceId: unit.source.id,
		}
		if (!(await tryAdoptExistingSample(ctx, metadata))) {
			const path = ctx.store.referenceFilePath(ctx.styleId, unit.source.file)
			const rawBytes = await readFile(path)
			await persistSample(ctx, rawBytes, metadata)
		}
		done += 1
		ctx.progress({
			detail: `已复用原图立绘：${unit.label}`,
			imagesDone: done,
			imagesTotal: total,
		})
	}

	// 2. 非干净立绘人物转换 + 场景/CG 16:9 转换（先落盘候选字节再审核，最多重画 1 次）。
	for (const [position, unit] of pendingConversions.entries()) {
		ctx.signal.throwIfAborted()
		const current = await ctx.store.get(ctx.styleId)
		const source = current.references.find(
			(candidate) => candidate.id === unit.source.id,
		)
		if (!source) {
			ctx.progress({
				detail: `生成样本（${unit.label}对应原图已删除，跳过）`,
				imagesDone: done,
				imagesTotal: total,
			})
			continue
		}

		const assetType =
			unit.kind === 'convert-sprite'
				? 'sprite'
				: unit.kind === 'convert-scene'
					? 'scene'
					: 'cg'
		const tags =
			unit.kind === 'convert-sprite'
				? { gender: unit.figure.gender, age: unit.figure.age }
				: source.tags
		const metadata: SampleMetadata = {
			assetType,
			...(tags ? { tags } : {}),
			slot: unit.key,
			sampleSource: 'converted',
			sourceReferenceId: source.id,
		}

		// 若上次在「写出最终样本文件」与「写入 style.json」之间中断，直接收编不重画不重审。
		if (await tryAdoptExistingSample(ctx, metadata)) {
			done += 1
			ctx.progress({
				detail: `生成样本：${unit.label}`,
				imagesDone: done,
				imagesTotal: total,
			})
			continue
		}

		if (!ctx.vision) throw new Error('视觉模型未配置，无法审核转换样本')
		const vision = ctx.vision
		const sourceRaw = await readFile(
			ctx.store.referenceFilePath(ctx.styleId, source.file),
		)
		const [sourcePng] = await readReferencePngs(ctx, [source])
		const sourceVision = await prepareVisionImage(sourceRaw, source.file)
		const isSprite = unit.kind === 'convert-sprite'
		const size = sampleSize(isSprite)
		const buildPrompt = (retryNote?: string) => {
			if (unit.kind === 'convert-sprite')
				return convertSpritePrompt(unit.figure.locator, retryNote)
			if (unit.kind === 'convert-scene') return convertScenePrompt(retryNote)
			return convertCgPrompt(retryNote)
		}

		ctx.progress({
			detail: `生成样本：${unit.label}`,
			imagesDone: done,
			imagesTotal: total,
		})
		ctx.signal.throwIfAborted()

		const savedPending = current.conversionPending?.find(
			(entry) => entry.slot === unit.key,
		)
		const attempts: readonly (1 | 2)[] = savedPending ? [2] : [1, 2]
		let lastIssues: string[] = savedPending ? [...savedPending.issues] : []
		let acceptedBytes: Buffer | undefined

		for (const attempt of attempts) {
			const pendingFile = pendingConversionPath(styleDir, unit.key, attempt)
			let candidateBytes: Buffer
			if (await fileExists(pendingFile)) {
				candidateBytes = await readFile(pendingFile)
			} else {
				const retryNote =
					attempt === 2 && lastIssues.length ? lastIssues.join('；') : undefined
				const renderResult = await render(
					buildPrompt(retryNote),
					[sourcePng],
					size,
					isSprite,
				)
				if ('error' in renderResult) {
					if (renderResult.error.code === 'cancelled')
						ctx.signal.throwIfAborted()
					throw new StyleStepError(
						`生成样本「${unit.label}」失败，点重试可以只补没画出来的`,
						[
							{
								index: position + 1,
								unit: `样本·${unit.label}`,
								message: renderResult.error.message,
							},
						],
					)
				}
				// 已付费画出的候选图先落盘再检查中断，重跑只补审核而不重新付费画图。
				await writeAtomicFile(pendingFile, renderResult.bytes)
				candidateBytes = renderResult.bytes
			}
			ctx.signal.throwIfAborted()

			const candidateVision = await prepareVisionImage(
				candidateBytes,
				'candidate.png',
			)
			const verdict = await reviewConversion(
				ctx,
				vision,
				unit.kind,
				sourceVision,
				candidateVision,
				unit.key,
				attempt,
			)
			if (verdict.pass) {
				acceptedBytes = candidateBytes
				break
			}
			lastIssues = verdict.issues
			if (attempt === 1) {
				await ctx.store.update(ctx.styleId, (draft) => {
					const rest = (draft.conversionPending ?? []).filter(
						(entry) => entry.slot !== unit.key,
					)
					draft.conversionPending = [
						...rest,
						{ slot: unit.key, issues: [...lastIssues] },
					]
				})
				await rm(pendingFile, { force: true })
				ctx.progress({
					detail: `样本未通过审核，正在重画：${unit.label}`,
					imagesDone: done,
					imagesTotal: total,
				})
				ctx.signal.throwIfAborted()
			}
		}

		if (!acceptedBytes) {
			await ctx.store.update(ctx.styleId, (draft) => {
				const dropped = new Set(draft.droppedSampleSlots ?? [])
				dropped.add(unit.key)
				draft.droppedSampleSlots = [...dropped]
				if (draft.conversionPending?.length) {
					draft.conversionPending = draft.conversionPending.filter(
						(entry) => entry.slot !== unit.key,
					)
				}
			})
			await cleanupPendingConversionFiles(styleDir, unit.key)
			done += 1
			const reason = lastIssues.length ? `（${lastIssues.join('；')}）` : ''
			ctx.progress({
				detail: `样本重画后仍未通过审核，已跳过：${unit.label}${reason}`,
				imagesDone: done,
				imagesTotal: total,
			})
			continue
		}

		await persistSample(ctx, acceptedBytes, metadata)
		await cleanupPendingConversionFiles(styleDir, unit.key)
		ctx.signal.throwIfAborted()
		done += 1
		ctx.progress({
			detail: `生成样本：${unit.label}`,
			imagesDone: done,
			imagesTotal: total,
		})
	}

	// 3. 补画：立绘目标总计 ≥ 6 且男女各 ≥ 3。
	const afterPhaseOne = await ctx.store.get(ctx.styleId)
	const spriteSamples = afterPhaseOne.references.filter(
		(ref) =>
			ref.origin === 'sample' &&
			ref.assetType === 'sprite' &&
			ref.sampleStatus !== 'discarded',
	)
	const femaleSprites = spriteSamples.filter(
		(ref) => ref.tags?.gender === 'female',
	)
	const maleSprites = spriteSamples.filter((ref) => ref.tags?.gender === 'male')
	const needFemale = Math.max(0, targetSpritePerGender - femaleSprites.length)
	const needMale = Math.max(0, targetSpritePerGender - maleSprites.length)

	if (needFemale > 0 || needMale > 0) {
		const currentUsable = usableOriginals(afterPhaseOne.references)
		if (currentUsable.length > 0) {
			const drawnSlots = new Set(
				afterPhaseOne.references.flatMap((ref) =>
					ref.origin === 'sample' &&
					ref.slot &&
					ref.sampleStatus !== 'discarded'
						? [ref.slot]
						: [],
				),
			)
			const unfulfilled = (afterPhaseOne.fillDesigns ?? []).filter(
				(design) => !drawnSlots.has(design.key),
			)
			const reusedFemale = unfulfilled
				.filter((design) => design.gender === 'female')
				.slice(0, needFemale)
			const reusedMale = unfulfilled
				.filter((design) => design.gender === 'male')
				.slice(0, needMale)
			const shortFemale = needFemale - reusedFemale.length
			const shortMale = needMale - reusedMale.length

			let newlyDesigned: StyleFillDesign[] = []
			if (shortFemale > 0 || shortMale > 0) {
				if (!ctx.vision) throw new Error('视觉模型未配置，无法设计补画角色')
				const femaleAgesPresent = new Set<AgeBand>([
					...femaleSprites.flatMap((r) => (r.tags?.age ? [r.tags.age] : [])),
					...reusedFemale.map((d) => d.age),
				])
				const maleAgesPresent = new Set<AgeBand>([
					...maleSprites.flatMap((r) => (r.tags?.age ? [r.tags.age] : [])),
					...reusedMale.map((d) => d.age),
				])
				const existingCount = (afterPhaseOne.fillDesigns ?? []).length
				const slotsToDesign: { key: string; gender: Gender; age: AgeBand }[] =
					[]
				for (const age of pickMissingAges(femaleAgesPresent, shortFemale)) {
					slotsToDesign.push({
						key: `fill:female:${existingCount + slotsToDesign.length}`,
						gender: 'female',
						age,
					})
				}
				for (const age of pickMissingAges(maleAgesPresent, shortMale)) {
					slotsToDesign.push({
						key: `fill:male:${existingCount + slotsToDesign.length}`,
						gender: 'male',
						age,
					})
				}
				ctx.progress({
					detail: '设计补画角色',
					imagesDone: done,
					imagesTotal:
						total +
						slotsToDesign.length +
						reusedFemale.length +
						reusedMale.length,
				})
				ctx.signal.throwIfAborted()
				newlyDesigned = await designFillCharacters(
					ctx,
					ctx.vision,
					currentUsable,
					slotsToDesign,
				)
				await ctx.store.update(ctx.styleId, (draft) => {
					draft.fillDesigns = [...(draft.fillDesigns ?? []), ...newlyDesigned]
				})
				ctx.signal.throwIfAborted()
			}

			const fillJobs = [...reusedFemale, ...reusedMale, ...newlyDesigned]
			total += fillJobs.length
			for (const [fillIndex, design] of fillJobs.entries()) {
				ctx.signal.throwIfAborted()
				const current = await ctx.store.get(ctx.styleId)
				const currentStyleText = effectiveDescription(current)
				const picked = pickFillStyleReferences(current.references, {
					gender: design.gender,
					age: design.age,
				})
				if (!picked.length) {
					ctx.progress({
						detail: `生成补画样本（${design.name}没有可用的彩色原图参考，跳过）`,
						imagesDone: done,
						imagesTotal: total,
					})
					continue
				}
				const refs = await readReferencePngs(ctx, picked)
				const prompt = compileStylePrompt({
					kind: 'character',
					description: `${design.name}的立绘。`,
					style: currentStyleText,
					referenceCount: refs.length,
					characters: [
						sampleCharacter(
							design.name,
							[design.hair, design.eyes, design.build],
							design.colors,
						),
					],
					slots: {
						subject: `${design.name}，一名${ageLabels[design.age]}${genderLabels[design.gender]}，穿着${design.costume}`,
						pose: '自然站立，面向观者，表情平静。',
						camera: '',
						lighting: '',
						mood: '平静。',
					},
				})
				const unitLabel = `补画·${genderLabels[design.gender]}（${design.name}）`
				ctx.progress({
					detail: `生成样本：${unitLabel}`,
					imagesDone: done,
					imagesTotal: total,
				})
				const metadata: SampleMetadata = {
					assetType: 'sprite',
					tags: { gender: design.gender, age: design.age },
					slot: design.key,
					sampleSource: 'fill',
				}
				if (!(await tryAdoptExistingSample(ctx, metadata))) {
					ctx.signal.throwIfAborted()
					const result = await render(prompt, refs, sampleSize(true), true)
					if ('error' in result) {
						if (result.error.code === 'cancelled') ctx.signal.throwIfAborted()
						throw new StyleStepError(
							`生成样本「${unitLabel}」失败，点重试可以只补没画出来的`,
							[
								{
									index: pendingConversions.length + fillIndex + 1,
									unit: `样本·${unitLabel}`,
									message: result.error.message,
								},
							],
						)
					}
					await persistSample(ctx, result.bytes, metadata)
				}
				ctx.signal.throwIfAborted()
				done += 1
				ctx.progress({
					detail: `生成样本：${unitLabel}`,
					imagesDone: done,
					imagesTotal: total,
				})
			}
		}
	}

	await ctx.store.update(ctx.styleId, (draft) => {
		draft.steps.samples = { state: 'done' }
	})
}
