import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Usage } from '@earendil-works/pi-ai'
import { obj, str } from '@earendil-works/pi-schema'
import sharp from 'sharp'
import { AgentRunError, runStructured } from '../agent/index.js'
import { loadPrompt } from '../agent/prompts.js'
import type { ConfigStore } from '../config'
import type { EventEnvelope } from '../contract'
import {
	type StyleDto,
	styleConfirmBlockers,
	styleStepNameValues,
} from '../contract/style-library'
import {
	type ImageConfig,
	imageSize,
	resolveImageCapabilities,
} from '../models/image'
import type { TextConnection } from '../models/text'
import { imageRenderer } from '../pipeline/art/models'
import type { RenderImage } from '../pipeline/art/production'
import { compileImagePrompt, type Drawing } from '../pipeline/art/prompt'
import type { Registry } from '../registry'
import type { ReplayOptions } from '../replay'
import {
	rankSpriteStyleReferences,
	styleReferenceSelectionLimit,
} from '../style-reference-ranking'
import { SpendBudgetError } from '../usage/spend.js'
import { usageConnections, usagePricing } from '../usage/text-slots'
import {
	activeAnalysisStep,
	isAnalysisBusy,
	type RunnerDeps,
	resumeAnalysis,
	startAnalysis,
	stopAnalysisAndWait,
} from './analysis/runner'
import {
	readReferencePngBuffers,
	renderUnavailable,
	sampleSize,
	toLosslessWebp,
	usableOriginals,
} from './analysis/steps'
import {
	prepareVisionImage,
	totalsToUsage,
	usageCapture,
	visionAgentContext,
} from './analysis/vision'
import { deriveStyleStatus } from './status'
import { createStyleLibraryStore, effectiveDescription } from './store'
import { parseStyleRecord, type StyleRecord, type UsageRecorder } from './types'

/**
 * 画风库命令实现：存储读写、事件发布、分析调度与手动试画接线。
 */

type Publish = (envelope: EventEnvelope) => void

export type StyleLibraryDeps = {
	dataDir: string
	config: ConfigStore
	publish: Publish
	trashItems?: (paths: string[]) => Promise<void>
	strictReplayOptions(): ReplayOptions | undefined
}

function notFound(message: string): never {
	throw { code: 'not_found', message }
}

/**
 * 画风库用量记录（契约 §6）：应用级追加文件 `<dataDir>/usage-style-library.jsonl`。
 */
function createStyleLibraryUsageRecorder(
	dataDir: string,
): (styleId: string) => UsageRecorder {
	const file = join(dataDir, 'usage-style-library.jsonl')

	function append(styleId: string, row: Record<string, unknown>) {
		const line = `${JSON.stringify({ timestamp: Date.now(), styleId, ...row })}\n`
		void appendFile(file, line, 'utf8').catch((error: unknown) =>
			console.error('style-library usage row not written', error),
		)
	}

	return (styleId) => ({
		text(model: string, usage: Usage, source?: object) {
			const identity = (source && usageConnections.get(source)) ?? null
			const priced = source ? (usagePricing.get(source) ?? false) : false
			append(styleId, {
				kind: 'text',
				model,
				providerName: identity?.providerName ?? null,
				connection: identity?.connection ?? null,
				tokens: {
					input: usage.input,
					output: usage.output,
					cacheRead: usage.cacheRead,
					cacheWrite: usage.cacheWrite,
				},
				cost: priced ? usage.cost.total : null,
			})
		},
		image(model, imageCount, costUsd, source) {
			if (!imageCount) return
			const identity = (source && usageConnections.get(source)) ?? null
			append(styleId, {
				kind: 'image',
				model,
				providerName: identity?.providerName ?? null,
				connection: identity?.connection ?? null,
				imageCount,
				cost: costUsd ?? null,
			})
		},
	})
}

const mimeTypes: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
}

const stepNames = styleStepNameValues
const composeTrialPromptAsset = loadPrompt('style.compose-trial')
const composeTrialOutput = obj({ prompt: str({ minLength: 1 }) })

function imageExtension(fileName: string): string {
	const uploaded = fileName.includes('.')
		? fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
		: ''
	return ['.png', '.jpg', '.jpeg', '.webp'].includes(uploaded)
		? uploaded
		: '.png'
}

export function registerStyleLibraryCommands(
	registry: Registry,
	deps: StyleLibraryDeps,
) {
	const { dataDir, config, publish, strictReplayOptions } = deps
	const stylesDir = join(dataDir, 'styles')
	const store = createStyleLibraryStore(stylesDir)
	const bindUsage = createStyleLibraryUsageRecorder(dataDir)
	const analysisStarting = new Map<string, number>()
	const deletingStyles = new Map<string, number>()
	const activeTrials = new Map<
		string,
		Set<{ controller: AbortController; done: Promise<void> }>
	>()

	function isDeleting(styleId: string): boolean {
		return (deletingStyles.get(styleId) ?? 0) > 0
	}

	function incrementMap(map: Map<string, number>, key: string): void {
		map.set(key, (map.get(key) ?? 0) + 1)
	}

	function decrementMap(map: Map<string, number>, key: string): void {
		const next = (map.get(key) ?? 0) - 1
		if (next <= 0) map.delete(key)
		else map.set(key, next)
	}

	function toDto(style: StyleRecord): StyleDto {
		const running = activeAnalysisStep(style.id)
		const steps = { ...style.steps }
		if (running && steps[running].state === 'pending')
			steps[running] = { state: 'running' }
		return {
			id: style.id,
			name: style.name,
			userDescription: style.userDescription,
			generatedDescription: style.generatedDescription,
			status: running && style.status !== 'ready' ? 'analyzing' : style.status,
			referenceMode: style.referenceMode,
			version: style.version,
			steps,
			references: style.references.map(
				({
					figures: _figures,
					slot: _slot,
					classified: _classified,
					...rest
				}) => rest,
			),
			trials: style.trials,
		}
	}

	function publishChanged(styleId: string) {
		publish({
			scope: 'app',
			scopeId: 'app',
			seq: 0,
			at: new Date().toISOString(),
			event: { type: 'styleLibrary.changed', payload: { styleId } },
		})
	}

	async function vision(): Promise<TextConnection | undefined> {
		return config.resolveRoleModel('reviewer-visual')
	}

	async function render(
		signal: AbortSignal,
		recordUsage: UsageRecorder,
	): Promise<RenderImage | undefined> {
		const image: ImageConfig = await config.resolveImageModel()
		if (!image.model.trim() || !image.baseUrl.trim()) return undefined
		const caps = resolveImageCapabilities(image.family)
		return async (prompt, refs, size, transparent) => {
			const targetSize = imageSize(
				caps,
				image.nativeMaxEdge,
				size.height > size.width,
			)
			const result = await imageRenderer(image, {
				replay: strictReplayOptions(),
				signal,
			})(prompt, refs, targetSize, transparent)
			if ('bytes' in result) recordUsage.image(image.model, 1, null, image)
			return result
		}
	}

	function runnerDeps(styleId: string): RunnerDeps {
		const recordUsage = bindUsage(styleId)
		return {
			store,
			vision,
			render: (signal) => render(signal, recordUsage),
			publish,
			recordUsage,
		}
	}

	async function updateAndPublish(
		styleId: string,
		mutate: (style: StyleRecord) => void,
	) {
		const style = await store.update(styleId, mutate)
		publishChanged(styleId)
		return style
	}

	registry.register('styleLibrary.list', async () => ({
		styles: (await store.list()).map(toDto),
	}))

	registry.register('styleLibrary.create', async (input) => {
		const style = await store.create(input)
		publishChanged(style.id)
		return toDto(style)
	})

	registry.register('styleLibrary.uploadReference', async (input) => {
		await store.addReference(input.styleId, {
			fileName: input.fileName,
			bytes: new Uint8Array(Buffer.from(input.bytesBase64, 'base64')),
		})
		const style = await store.update(input.styleId, (draft) => {
			const needsReset = stepNames.some(
				(name) => draft.steps[name].state !== 'pending',
			)
			if (!needsReset) return
			for (const name of stepNames) {
				if (draft.steps[name].state !== 'running')
					draft.steps[name] = { state: 'pending' }
			}
			draft.droppedSampleSlots = []
			draft.conversionPending = []
			if (draft.status === 'ready') draft.status = 'analyzing'
			draft.status = deriveStyleStatus(draft)
		})
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.deleteReference', async (input) => {
		await store.removeReference(input.styleId, input.referenceId)
		const style = await store.update(input.styleId, (draft) => {
			if (draft.steps.classify.state === 'failed') {
				draft.steps.classify = { state: 'pending' }
				draft.status = deriveStyleStatus(draft)
			}
		})
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.updateReference', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				const reference = style.references.find(
					(entry) => entry.id === input.referenceId,
				)
				if (!reference) notFound('画风库中找不到这张参考图')
				if (
					input.assetType !== undefined &&
					input.assetType !== reference.assetType
				) {
					reference.assetType = input.assetType
					// 类型改为非立绘（如误判的立绘改为 CG/场景）或从 CG/场景改成立绘时，
					// 不能再沿用原先的 cleanSprite 直用标记，交由样本生成按新类型转换。
					reference.cleanSprite = false
				}
				if (input.tags !== undefined) {
					reference.tags =
						input.tags.gender !== undefined || input.tags.age !== undefined
							? input.tags
							: undefined
					if (reference.figures?.length === 1) {
						const [only] = reference.figures
						if (input.tags.gender) only.gender = input.tags.gender
						if (input.tags.age) only.age = input.tags.age
					}
				}
				if (input.color !== undefined) reference.color = input.color
				reference.classificationEdited = true
			}),
		),
	)

	registry.register('styleLibrary.rename', async (input) => {
		const name = input.name.trim()
		if (!name) throw { code: 'invalid_state', message: '画风名称不能为空' }
		return toDto(
			await updateAndPublish(input.styleId, (style) => {
				style.name = name
			}),
		)
	})

	registry.register('styleLibrary.updateDescription', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				if (input.userDescription !== undefined)
					style.userDescription = input.userDescription
				if (input.generatedDescription !== undefined)
					style.generatedDescription = input.generatedDescription
			}),
		),
	)

	registry.register('styleLibrary.startAnalysis', async (input) => {
		if (isDeleting(input.styleId)) notFound('画风库中找不到这个画风')
		if (activeTrials.get(input.styleId)?.size) {
			throw {
				code: 'invalid_state',
				message: '试画正在进行中，请等待试画完成后再开始分析',
			}
		}
		incrementMap(analysisStarting, input.styleId)
		try {
			const style = await updateAndPublish(input.styleId, (draft) => {
				if (draft.status === 'ready') draft.status = 'analyzing'
				for (const name of stepNames) {
					if (draft.steps[name].state === 'failed')
						draft.steps[name] = { state: 'pending' }
				}
				draft.status = deriveStyleStatus(draft)
			})
			if (isDeleting(input.styleId)) notFound('画风库中找不到这个画风')
			void startAnalysis(runnerDeps(input.styleId), input.styleId).catch(
				(error: unknown) => {
					console.error('style-library analysis failed to start', error)
				},
			)
			return toDto(style)
		} finally {
			decrementMap(analysisStarting, input.styleId)
		}
	})

	registry.register('styleLibrary.stopAnalysis', async (input) => {
		await stopAnalysisAndWait(input.styleId)
		return toDto(
			await updateAndPublish(input.styleId, (draft) => {
				for (const name of stepNames) {
					if (draft.steps[name].state === 'running')
						draft.steps[name] = { state: 'pending' }
				}
				draft.status = deriveStyleStatus(draft)
			}),
		)
	})

	registry.register('styleLibrary.confirmSamples', async (input) => {
		const deletions: string[] = []
		let clearedAll = false
		const style = await store.update(input.styleId, (draft) => {
			for (const referenceId of new Set([...input.keep, ...input.discard])) {
				const reference = draft.references.find(
					(entry) => entry.id === referenceId,
				)
				if (reference?.origin !== 'sample') notFound('画风库中找不到这张样本')
			}
			for (const referenceId of input.keep) {
				const reference = draft.references.find(
					(entry) => entry.id === referenceId,
				)
				if (reference) reference.sampleStatus = 'confirmed'
			}
			for (const referenceId of input.discard) {
				const index = draft.references.findIndex(
					(entry) => entry.id === referenceId,
				)
				if (index >= 0)
					deletions.push(
						...draft.references.splice(index, 1).map((entry) => entry.file),
					)
			}
			const hasRemainingSamples = draft.references.some(
				(entry) =>
					entry.origin === 'sample' && entry.sampleStatus !== 'discarded',
			)
			if (!hasRemainingSamples) {
				clearedAll = true
				draft.steps.samples = { state: 'pending' }
				draft.droppedSampleSlots = []
				draft.conversionPending = []
				if (draft.status === 'ready') draft.status = 'analyzing'
			}
			draft.status = deriveStyleStatus(draft)
		})
		for (const file of deletions) {
			await rm(store.referenceFilePath(input.styleId, file), { force: true })
		}
		if (clearedAll) {
			const samplesDir = join(store.styleDir(input.styleId), 'samples')
			const entries = await readdir(samplesDir).catch(() => [] as string[])
			for (const name of entries) {
				if (name.startsWith('pending-') && name.endsWith('.img')) {
					await rm(join(samplesDir, name), { force: true })
				}
			}
		}
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.confirm', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				const blockers = styleConfirmBlockers(style)
				if (blockers.includes('unfinished_analysis'))
					throw {
						code: 'invalid_state',
						message: '分析还没有跑完，等三步全部完成后再确认入库',
					}
				if (blockers.includes('no_confirmed_sample'))
					throw {
						code: 'invalid_state',
						message: '还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
					}
				if (input.generatedDescription !== undefined)
					style.generatedDescription = input.generatedDescription
				style.version += 1
				style.status = 'ready'
			}),
		),
	)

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
			const renderFn = await render(trialController.signal, recordUsage)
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
					style: effectiveDescription(style),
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
			publishChanged(input.styleId)
			return toDto(updated)
		} finally {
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
			const pickedOriginals =
				input.mode === 'suggest'
					? (typedOriginals.length ? typedOriginals : originals).slice(0, 4)
					: []
			const preparedOriginals = await Promise.all(
				pickedOriginals.map(async (reference) => {
					const raw = await readFile(
						store.referenceFilePath(input.styleId, reference.file),
					)
					return prepareVisionImage(raw, reference.file)
				}),
			)
			const imageHashes = preparedOriginals.map((img) =>
				createHash('sha256').update(img.bytes).digest('hex'),
			)

			const capture = usageCapture()
			const agentCtx = visionAgentContext(connection, signal, capture.events)
			const recordUsage = bindUsage(input.styleId)
			const contextText = [
				`模式：${input.mode}；素材类型：${input.assetType}`,
				styleText
					? `画风描述（仅作题材参考，禁止抄画风词进结果）：\n${styleText}`
					: undefined,
				input.characterDescription?.trim()
					? `角色描述：\n${input.characterDescription.trim()}`
					: undefined,
				input.prompt?.trim()
					? `创作者输入：\n${input.prompt.trim()}`
					: undefined,
				preparedOriginals.length
					? `附有 ${preparedOriginals.length} 张画风原图，按编号附在后面。`
					: undefined,
			]
				.filter(Boolean)
				.join('\n\n')

			const result = await runStructured(
				{
					prompt: composeTrialPromptAsset.ref,
					role: 'visual',
					cache: 'long',
					finishTool: {
						name: 'submit_trial_prompt',
						description:
							'Submit the composed visible-content trial prompt in Chinese. Submit exactly once.',
					},
					system: () => [
						{
							title: 'role',
							body: composeTrialPromptAsset.render({
								mode: input.mode,
								assetType: input.assetType,
							}),
						},
					],
					context: () => [
						{ type: 'text' as const, text: contextText },
						...preparedOriginals.flatMap((img, index) => [
							{ type: 'text' as const, text: `原图 ${index + 1}：` },
							{
								type: 'image' as const,
								mimeType: img.mimeType,
								data: img.bytes.toString('base64'),
							},
						]),
					],
					task: () =>
						'Compose the concrete visible-content prompt in Chinese and submit it via submit_trial_prompt.',
					tools: [],
					output: composeTrialOutput,
					verifierVersion: '1',
					budget: { turns: 2, softAt: 1 },
					onExhausted: 'escalate',
					scope: {
						stage: 'style-library-compose-trial',
						key: `style-library-compose-trial:${input.styleId}:${input.mode}:${input.assetType}`,
					},
				},
				{
					mode: input.mode,
					assetType: input.assetType,
					prompt: input.prompt ?? '',
					characterDescription: input.characterDescription ?? '',
					styleText,
					imageHashes,
				},
				agentCtx,
			).catch((error) => {
				if (error instanceof AgentRunError && error.kind === 'cancelled')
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

			if (result.status === 'escalated')
				throw new Error(`试画提示词模型没有给出结果：${result.reason}`)
			if (result.status === 'policy_blocked')
				throw new Error('试画提示词被内容策略拦截')

			recordUsage.text(
				connection.model,
				totalsToUsage(capture.totals, agentCtx.model),
				agentCtx.model,
			)
			return { prompt: result.value.prompt.trim() }
		},
	)

	registry.register('styleLibrary.setReferenceMode', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				style.referenceMode = input.mode
				style.status = deriveStyleStatus(style)
			}),
		),
	)

	registry.register('styleLibrary.deleteStyle', async (input) => {
		incrementMap(deletingStyles, input.styleId)
		try {
			await stopAnalysisAndWait(input.styleId)
			const trialsInFlight = activeTrials.get(input.styleId)
			if (trialsInFlight?.size) {
				const pending = [...trialsInFlight]
				for (const entry of pending) entry.controller.abort()
				await Promise.all(pending.map((entry) => entry.done))
			}
			const directory = await store.remove(input.styleId)
			if (input.trash) {
				if (!deps.trashItems)
					throw { code: 'unsupported', message: '当前环境没有系统回收站' }
				try {
					await deps.trashItems([directory])
				} catch (error) {
					throw {
						code: 'internal',
						message: `回收站拒绝了这个画风目录：${error instanceof Error ? error.message : String(error)}`,
					}
				}
				publishChanged(input.styleId)
				return { removed: true as const, trashed: true }
			}
			await rm(directory, { recursive: true, force: true })
			publishChanged(input.styleId)
			return { removed: true as const, trashed: false }
		} finally {
			decrementMap(deletingStyles, input.styleId)
		}
	})

	registry.register('styleLibrary.readFile', async (input) => {
		await store.get(input.styleId)
		const path = store.referenceFilePath(input.styleId, input.file)
		let bytes: Buffer
		try {
			bytes = await readFile(path)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT')
				notFound('画风库中找不到这个文件')
			throw error
		}
		const extension = input.file
			.slice(input.file.lastIndexOf('.'))
			.toLowerCase()
		return {
			bytesBase64: bytes.toString('base64'),
			mimeType: mimeTypes[extension] ?? 'application/octet-stream',
		}
	})

	// 启动扫描恢复（契约 §2/§6）：进程重启时被打断的分析自动补跑。
	void (async () => {
		try {
			await mkdir(stylesDir, { recursive: true })
			for (const entry of await readdir(stylesDir)) {
				let raw: string
				try {
					raw = await readFile(join(stylesDir, entry, 'style.json'), 'utf8')
				} catch {
					continue
				}
				let parsed: unknown
				try {
					parsed = JSON.parse(raw)
				} catch {
					continue
				}
				const parsedRecord = parseStyleRecord(parsed)
				if (!parsedRecord) continue
				const interrupted = stepNames.some(
					(name) => parsedRecord.record.steps[name].state === 'running',
				)
				if (!interrupted) continue
				if (
					isDeleting(parsedRecord.record.id) ||
					activeTrials.get(parsedRecord.record.id)?.size
				) {
					continue
				}
				void resumeAnalysis(
					runnerDeps(parsedRecord.record.id),
					parsedRecord.record.id,
				).catch((error: unknown) => {
					console.error(
						`style-library resume failed for ${parsedRecord.record.id}`,
						error,
					)
				})
			}
		} catch (error) {
			console.error('style-library startup scan failed', error)
		}
	})()
}
