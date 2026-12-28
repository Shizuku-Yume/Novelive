import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { obj, str } from '@earendil-works/pi-schema'
import sharp from 'sharp'
import { AgentRuntimeError } from '../agent-runtime'
import { styleStepNameValues } from '../contract/style-library'
import type { CommandRegistryLike } from '../registry'
import {
	rankSpriteStyleReferences,
	styleReferenceSelectionLimit,
} from '../style-reference-ranking'
import { SpendBudgetError } from '../usage'
import { compileImagePrompt, type Drawing } from './analysis/prompt-compiler'
import { loadPrompt } from './analysis/prompts'
import { isAnalysisBusy } from './analysis/runner'
import {
	readReferencePngBuffers,
	renderUnavailable,
	sampleSize,
	toLosslessWebp,
	usableOriginals,
} from './analysis/steps'
import { prepareVisionImage, runVisionStructured } from './analysis/vision'
import {
	imageExtension,
	notFound,
	type StyleCommandContext,
} from './commands-context'
import { effectiveDescription } from './store'

const stepNames = styleStepNameValues
const composeTrialPromptAsset = loadPrompt('style.compose-trial')
const composeTrialOutput = obj({ prompt: str({ minLength: 1 }) })

function trialExclusions(tags: string[] | undefined) {
	if (!tags?.length) return ''
	const exclusions = new Set<string>()
	for (const tag of tags) {
		const value = tag.trim()
		if (value) exclusions.add(value)
	}
	return exclusions.size ? `画面排除要求：${[...exclusions].join('；')}` : ''
}

export function registerTrialCommands(
	registry: CommandRegistryLike,
	ctx: StyleCommandContext,
) {
	const {
		store,
		bindUsage,
		render,
		vision,
		activeTrials,
		analysisStarting,
		isDeleting,
		publishChanged,
		toDto,
	} = ctx

	registry.register('styleLibrary.drawTrial', async (input, signal) => {
		const trimmedPrompt = input.prompt.trim()
		if (!trimmedPrompt)
			throw { code: 'invalid_state', message: '请先输入试画内容描述' }
		if (isDeleting(input.styleId)) notFound('画风库中找不到这个画风')
		if (
			(analysisStarting.get(input.styleId) ?? 0) > 0 ||
			isAnalysisBusy(input.styleId)
		) {
			throw {
				code: 'invalid_state',
				message: '分析正在进行中，请等待完成或停止后再试画',
			}
		}

		const trialController = new AbortController()
		const forwardAbort = () => trialController.abort()
		if (signal.aborted) trialController.abort()
		else signal.addEventListener('abort', forwardAbort, { once: true })
		const done = Promise.withResolvers<void>()
		const trialEntry = { controller: trialController, done: done.promise }
		let set = activeTrials.get(input.styleId)
		if (!set) {
			set = new Set()
			activeTrials.set(input.styleId, set)
		}
		set.add(trialEntry)
		let releaseDelivery: (() => void) | undefined

		try {
			const style = await store.get(input.styleId)
			if (stepNames.some((name) => style.steps[name].state === 'running')) {
				throw {
					code: 'invalid_state',
					message: '分析正在进行中，请等待完成或停止后再试画',
				}
			}
			trialController.signal.throwIfAborted()

			const recordUsage = bindUsage(input.styleId)
			let clearDelivery: (() => Promise<void>) | undefined
			const renderFn = await render(trialController.signal, recordUsage, {
				styleId: input.styleId,
				confirmResend: input.confirmResend,
				delivered: (clear, release) => {
					clearDelivery = clear
					releaseDelivery = release
				},
			})
			if (!renderFn) renderUnavailable()

			// 与正式出图同一套参考图挑选规则：samples 模式取未弃用样本，originals 模式取可用彩色原图。
			const pool =
				style.referenceMode === 'samples'
					? style.references.filter(
							(reference) =>
								reference.origin === 'sample' &&
								reference.color !== 'mono' &&
								reference.sampleStatus !== 'discarded',
						)
					: usableOriginals(style.references)
			const typed = pool.filter(
				(reference) => reference.assetType === input.assetType,
			)
			const picked =
				input.assetType === 'sprite'
					? rankSpriteStyleReferences(
							typed,
							undefined,
							styleReferenceSelectionLimit,
						)
					: typed.slice(0, styleReferenceSelectionLimit)

			const refBuffers = await readReferencePngBuffers(
				(file) => store.referenceFilePath(input.styleId, file),
				picked,
			)
			const drawingReferences: Drawing['references'] = picked.map(
				(_, index) => ({
					path: `reference-${index + 1}.png`,
					role: 'style' as const,
					label: `style reference ${index + 1}`,
				}),
			)

			let characterRefRaw: Buffer | undefined
			let characterRefExtension = '.png'
			if (input.characterReference) {
				characterRefRaw = Buffer.from(
					input.characterReference.bytesBase64,
					'base64',
				)
				characterRefExtension = imageExtension(
					input.characterReference.fileName,
				)
				const identityPng =
					characterRefExtension === '.png'
						? characterRefRaw
						: await sharp(characterRefRaw).png().toBuffer()
				refBuffers.push(identityPng)
				drawingReferences.push({
					path: 'character-ref.png',
					role: 'identity',
					label: 'character identity reference',
				})
			}

			const trimmedCharacter = input.characterDescription?.trim()
			const kind =
				input.assetType === 'sprite'
					? 'character'
					: input.assetType === 'scene'
						? 'location'
						: 'cg'
			const compiledPrompt = compileImagePrompt(
				{
					kind,
					description: trimmedPrompt,
					...(trimmedCharacter
						? { characterDescriptionFallback: trimmedCharacter }
						: {}),
					style: [
						effectiveDescription(style),
						trialExclusions(style.negativePrompts),
					]
						.filter(Boolean)
						.join('\n'),
					references: drawingReferences,
					characters: [],
					keep: [],
				},
				{
					subject: trimmedPrompt,
					pose: '',
					camera: '',
					lighting: '',
					mood: '',
				},
			)

			trialController.signal.throwIfAborted()
			const portrait = input.assetType === 'sprite'
			const result = await renderFn(
				compiledPrompt,
				refBuffers,
				sampleSize(portrait),
				portrait,
			)
			if ('error' in result) {
				if (result.error.code === 'cancelled')
					trialController.signal.throwIfAborted()
				throw { code: result.error.code, message: result.error.message }
			}
			trialController.signal.throwIfAborted()

			const trialId = randomUUID().replaceAll('-', '').slice(0, 12)
			const file = `trials/${trialId}.webp`
			const characterRefFile = characterRefRaw
				? `trials/${trialId}-ref${characterRefExtension}`
				: undefined
			const webp = await toLosslessWebp(result.bytes)
			trialController.signal.throwIfAborted()

			const updated = await store.addTrial(input.styleId, {
				trial: {
					id: trialId,
					assetType: input.assetType,
					prompt: trimmedPrompt,
					...(trimmedCharacter
						? { characterDescription: trimmedCharacter }
						: {}),
					...(characterRefFile ? { characterReference: characterRefFile } : {}),
					file,
					at: Date.now(),
				},
				imageBytes: webp,
				...(characterRefRaw ? { characterRefBytes: characterRefRaw } : {}),
			})
			await clearDelivery?.().catch((error: unknown) => {
				console.error('Could not remove a committed trial checkpoint', error)
			})
			publishChanged(input.styleId)
			return toDto(updated)
		} finally {
			releaseDelivery?.()
			signal.removeEventListener('abort', forwardAbort)
			const entries = activeTrials.get(input.styleId)
			if (entries) {
				entries.delete(trialEntry)
				if (entries.size === 0) activeTrials.delete(input.styleId)
			}
			done.resolve()
		}
	})

	registry.register('styleLibrary.deleteTrial', async (input) => {
		const deletions: string[] = []
		const style = await store.update(input.styleId, (draft) => {
			const index = draft.trials.findIndex(
				(entry) => entry.id === input.trialId,
			)
			if (index < 0) notFound('画风库中找不到这张试画')
			const [removed] = draft.trials.splice(index, 1)
			deletions.push(removed.file)
			if (removed.characterReference) deletions.push(removed.characterReference)
		})
		for (const file of deletions) {
			await rm(store.referenceFilePath(input.styleId, file), { force: true })
		}
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register(
		'styleLibrary.composeTrialPrompt',
		async (input, signal) => {
			if (input.mode === 'polish' && !input.prompt?.trim()) {
				throw { code: 'invalid_state', message: '先填写一段画面想法再润色' }
			}
			const style = await store.get(input.styleId)
			const connection = await vision()
			if (!connection) {
				throw {
					code: 'invalid_config',
					message: '视觉模型未配置，无法生成试画提示词',
				}
			}

			const styleText = effectiveDescription(style).trim()
			const originals = usableOriginals(style.references)
			const typedOriginals = originals.filter(
				(reference) => reference.assetType === input.assetType,
			)
			const character = input.mode === 'suggest' && input.characterReference
			const mode = character ? 'reference' : input.mode
			const pickedOriginals =
				mode === 'suggest'
					? (typedOriginals.length ? typedOriginals : originals).slice(0, 4)
					: []
			const images = await Promise.all(
				pickedOriginals.map(async (reference) => {
					const raw = await readFile(
						store.referenceFilePath(input.styleId, reference.file),
					)
					return prepareVisionImage(raw, reference.file)
				}),
			)
			if (character) {
				const raw = Buffer.from(character.bytesBase64, 'base64')
				const image = await prepareVisionImage(raw, character.fileName).catch(
					(cause) => {
						throw {
							code: 'invalid_state',
							message:
								'无法读取人物参考图，请重新上传 PNG、JPEG 或 WebP 图片。',
							cause,
						}
					},
				)
				images.push(image)
			}
			const recordUsage = bindUsage(input.styleId)
			const contextText = [
				`模式：${mode}；素材类型：${input.assetType}`,
				character
					? '请观察所附人物参考图，结合创作者的角色描述写出画面提示词。立绘和剧情插画保留图中人物的外貌、发型、服饰特征；场景则从图中提取环境线索，不画人物。'
					: undefined,
				styleText
					? `画风描述（仅作题材参考，禁止抄画风词进结果）：\n${styleText}`
					: undefined,
				trialExclusions(style.negativePrompts),
				input.characterDescription?.trim()
					? `角色描述：\n${input.characterDescription.trim()}`
					: undefined,
				input.prompt?.trim()
					? `创作者输入：\n${input.prompt.trim()}`
					: undefined,
				mode === 'suggest' && images.length
					? `附有 ${images.length} 张画风原图，按编号附在后面。`
					: undefined,
			]
				.filter(Boolean)
				.join('\n\n')

			const result = await runVisionStructured({
				connection,
				signal,
				systemPrompt: composeTrialPromptAsset.render({
					mode,
					assetType: input.assetType,
				}),
				userMessage: [
					{
						type: 'text',
						text: `${contextText}\n\nCompose the concrete visible-content prompt in Chinese and submit it via submit_trial_prompt.`,
					},
					...images.flatMap((img, index) => [
						{
							type: 'text' as const,
							text: character ? '人物参考图：' : `原图 ${index + 1}：`,
						},
						{
							type: 'image' as const,
							mimeType: img.mimeType,
							data: img.bytes.toString('base64'),
						},
					]),
				],
				toolName: 'submit_trial_prompt',
				toolDescription:
					'Submit the composed visible-content trial prompt in Chinese. Submit exactly once.',
				outputSchema: composeTrialOutput,
				recordUsage,
			}).catch((error) => {
				if (error instanceof AgentRuntimeError && error.code === 'aborted')
					throw error
				for (
					let current: unknown = error;
					current instanceof Error;
					current = current.cause
				) {
					if (current instanceof SpendBudgetError) throw current
				}
				throw error
			})

			if (result.status === 'policy_blocked')
				throw new Error('试画提示词被内容策略拦截')

			return { prompt: result.value.prompt.trim() }
		},
	)
}
