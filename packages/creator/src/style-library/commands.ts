import { createHash, randomUUID } from 'node:crypto'
import {
	appendFile,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'

import { sanitizeCrewErrorMessage } from '../app/command-errors'
import {
	type StyleDto,
	styleConfirmBlockers,
	styleStepNameValues,
	uncertainSample,
} from '../contract/style-library'
import { whenFree } from '../fs-error'
import {
	type ImageConfig,
	imageRenderer,
	imageSize,
	type RenderImage,
	resolveImageCapabilities,
	type TextConnection,
} from '../models'
import type { CommandRegistryLike } from '../registry'
import { usageConnections } from '../usage'
import {
	activeAnalysisStep,
	type RunnerDeps,
	resumeAnalysis,
	startAnalysis,
	stopAnalysisAndWait,
} from './analysis/runner'
import {
	notFound,
	type StyleCommandContext,
	styleMimeTypes,
} from './commands-context'
import { registerReferenceCommands } from './commands-references'
import { registerTrialCommands } from './commands-trials'
import { deriveStyleStatus } from './status'
import { createStyleLibraryStore } from './store'
import { parseStyleRecord, type StyleRecord, type UsageRecorder } from './types'

export type { StyleLibraryDeps } from './commands-context'

import type { StyleLibraryDeps } from './commands-context'

const stepNames = styleStepNameValues

/**
 * 画风库命令实现：存储读写、事件发布、分析调度与手动试画接线。
 */

/**
 * 画风库用量记录（契约 §6）：应用级追加文件 `<dataDir>/usage-style-library.jsonl`。
 */
function createStyleLibraryUsageRecorder(
	dataDir: string,
	publish: StyleLibraryDeps['publish'],
): (styleId: string) => UsageRecorder {
	const file = join(dataDir, 'usage-style-library.jsonl')

	function append(row: { timestamp: number } & Record<string, unknown>) {
		const { timestamp } = row
		const line = `${JSON.stringify(row)}\n`
		void appendFile(file, line, 'utf8').then(
			() =>
				publish({
					scope: 'app',
					scopeId: 'app',
					seq: 0,
					at: new Date(timestamp).toISOString(),
					event: { type: 'usage.recorded', payload: { at: timestamp } },
				}),
			(error: unknown) =>
				console.error('style-library usage row not written', error),
		)
	}

	return (styleId) =>
		(kind, model, source, requestKey = randomUUID()) => {
			const identity = usageConnections.get(source)
			const request = {
				requestKey,
				timestamp: Date.now(),
				origin: 'style',
				styleId,
				kind,
				model,
				providerName: identity?.providerName ?? null,
				connection: identity?.connection ?? null,
			}
			append({ ...request, pending: true })
			let settled = false
			return (counts) => {
				if (settled) return
				settled = true
				append({
					...request,
					tokens: {
						input: counts.inputTokens ?? 0,
						output: counts.outputTokens ?? 0,
						cacheRead: counts.cacheReadTokens ?? 0,
						cacheWrite: counts.cacheWriteTokens ?? 0,
					},
					imageCount: counts.imageCount,
				})
			}
		}
}

export function registerStyleLibraryCommands(
	registry: CommandRegistryLike,
	deps: StyleLibraryDeps,
) {
	const { dataDir, config, publish, strictReplayOptions } = deps
	const stylesDir = join(dataDir, 'styles')
	const store = createStyleLibraryStore(stylesDir)
	const bindUsage = createStyleLibraryUsageRecorder(dataDir, publish)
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
			negativePrompts: style.negativePrompts ?? [],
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
		return config.resolveRoleModel('art_supervisor')
	}

	const openTrialInputs = new Set<string>()
	async function render(
		signal: AbortSignal,
		recordUsage: UsageRecorder,
		trial?: Parameters<StyleCommandContext['render']>[2],
	): Promise<RenderImage | undefined> {
		const image: ImageConfig = await config.resolveImageModel()
		if (!image.model.trim() || !image.baseUrl.trim()) return undefined
		const caps = resolveImageCapabilities(
			image.family,
			image.model,
			image.resolution,
		)
		return async (prompt, refs, size, transparent) => {
			const targetSize = imageSize(
				caps,
				image.nativeMaxEdge,
				size.height > size.width,
			)
			const directory =
				trial &&
				join(
					store.styleDir(trial.styleId),
					'.delivery',
					trial.sample ? 'samples' : 'trials',
				)
			const key =
				directory &&
				join(
					directory,
					'.pending-' +
						createHash('sha256')
							.update(
								JSON.stringify([
									image.baseUrl,
									image.model,
									image.quality,
									prompt,
									targetSize,
									transparent,
									refs.map((ref) =>
										createHash('sha256').update(ref).digest('hex'),
									),
								]),
							)
							.digest('hex'),
				)
			if (key && openTrialInputs.has(key))
				throw { code: 'conflict', message: '这次试画仍在处理中。' }
			if (key) openTrialInputs.add(key)
			async function read(path: string) {
				try {
					return await readFile(path)
				} catch (error) {
					if (
						error &&
						typeof error === 'object' &&
						'code' in error &&
						error.code === 'ENOENT'
					)
						return
					throw error
				}
			}
			async function save(path: string, content: Uint8Array | string) {
				if (directory) await mkdir(directory, { recursive: true })
				const temporary = path + '.tmp-' + randomUUID()
				try {
					await writeFile(temporary, content, { flag: 'wx', flush: true })
					await whenFree(() => rename(temporary, path))
				} catch (error) {
					await rm(temporary, { force: true })
					throw error
				}
			}
			if (key && trial)
				trial.delivered(
					async () => {
						await rm(key + '.sent', { force: true })
						await rm(key + '.url', { force: true })
						await rm(key + '.bytes', { force: true })
					},
					() => {
						openTrialInputs.delete(key)
					},
				)
			try {
				const pendingBytes = key ? await read(key + '.bytes') : undefined
				if (pendingBytes) return { bytes: pendingBytes }
				const pendingUrl = key
					? (await read(key + '.url'))?.toString('utf8')
					: undefined
				const uncertain = {
					code: 'image_delivery_unknown',
					message: trial?.sample
						? uncertainSample
						: '上次试画的结果不明，重新生成可能重复计费。',
				}
				if (key && !pendingUrl) {
					if (!trial?.confirmResend && (await read(key + '.sent')))
						throw uncertain
					signal.throwIfAborted()
					await save(key + '.sent', 'sent')
					if (trial) trial.confirmResend = false
				}
				let hasUrl = !!pendingUrl
				const result = await imageRenderer(image, {
					replay: strictReplayOptions(),
					confirmedTransientRetries: image.retries,
					resumeUrl: pendingUrl,
					checkpointUrl: key
						? async (url) => {
								await save(key + '.url', url)
								hasUrl = true
							}
						: undefined,
					onDispatch: () => recordUsage('image', image.model, image),
					signal,
				})(prompt, refs, targetSize, transparent)
				if ('bytes' in result) {
					if (key) await save(key + '.bytes', result.bytes)
				} else if (key && !hasUrl) {
					if (result.doNotRegenerate) {
						signal.throwIfAborted()
						throw uncertain
					}
					await rm(key + '.sent', { force: true })
				}
				return result
			} catch (error) {
				if (key) openTrialInputs.delete(key)
				throw error
			}
		}
	}

	function runnerDeps(styleId: string, confirmResend = false): RunnerDeps {
		const recordUsage = bindUsage(styleId)
		return {
			store,
			vision,
			render: (signal, delivered) =>
				render(
					signal,
					recordUsage,
					delivered
						? { styleId, delivered, sample: true, confirmResend }
						: undefined,
				),
			imageConcurrency: async () =>
				(await config.resolveImageModel()).concurrency,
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

	const ctx: StyleCommandContext = {
		deps,
		store,
		bindUsage,
		analysisStarting,
		deletingStyles,
		activeTrials,
		isDeleting,
		incrementMap,
		decrementMap,
		toDto,
		publishChanged,
		vision,
		render,
		runnerDeps,
		updateAndPublish,
	}
	registerReferenceCommands(registry, ctx)
	registerTrialCommands(registry, ctx)
	deps.registerWorkCommands?.(ctx)

	registry.register('styleLibrary.list', async () => ({
		styles: (await store.list()).map(toDto),
	}))

	registry.register('styleLibrary.create', async (input) => {
		const style = await store.create(input)
		publishChanged(style.id)
		return toDto(style)
	})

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
				if (input.negativePrompts !== undefined)
					style.negativePrompts = input.negativePrompts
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
			void startAnalysis(
				runnerDeps(input.styleId, input.confirmResend),
				input.styleId,
			).catch((error: unknown) => {
				console.error('style-library analysis failed to start', error)
			})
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

	registry.register('styleLibrary.confirm', async (input) =>
		toDto(
			await updateAndPublish(input.styleId, (style) => {
				const blockers = styleConfirmBlockers(style)
				if (blockers.includes('unfinished_analysis'))
					throw {
						code: 'invalid_state',
						message: '分析还没有跑完，等三步全部完成后再确认入库',
					}
				if (blockers.includes('no_sample'))
					throw {
						code: 'invalid_state',
						message: '一张样本都没有留下，重新分析后再确认入库',
					}
				for (const reference of style.references)
					if (reference.origin === 'sample')
						reference.sampleStatus = 'confirmed'
				if (input.generatedDescription !== undefined)
					style.generatedDescription = input.generatedDescription
				style.version += 1
				style.status = 'ready'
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
					// 回收站错误来自主进程（shell.trashItem），原始 message 可能是
					// 英文——契约内错误码的 message 原样穿透到 UI，只能在这里洗。
					const detail = sanitizeCrewErrorMessage(
						error instanceof Error ? error.message : String(error),
						'',
					)
					throw {
						code: 'internal',
						message: detail
							? `回收站拒绝了这个画风目录：${detail}`
							: '回收站拒绝了这个画风目录。',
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
			mimeType: styleMimeTypes[extension] ?? 'application/octet-stream',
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
