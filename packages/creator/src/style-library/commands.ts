import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Usage } from '@earendil-works/pi-ai'
import type { ConfigStore } from '../config'
import type { EventEnvelope } from '../contract'
import { styleConfirmBlockers } from '../contract/style-library'
import {
	type ImageConfig,
	imageSize,
	resolveImageCapabilities,
} from '../models/image'
import type { TextConnection } from '../models/text'
import { imageRenderer } from '../pipeline/art/models'
import type { RenderImage } from '../pipeline/art/production'
import type { Registry } from '../registry'
import type { ReplayOptions } from '../replay'
import { usageConnections, usagePricing } from '../usage/text-slots'
import {
	activeAnalysisStep,
	type RunnerDeps,
	resumeAnalysis,
	startAnalysis,
	stopAnalysis,
	stopAnalysisAndWait,
} from './analysis/runner'
import { redrawTrial } from './analysis/trial'
import { deriveStyleStatus } from './status'
import { createStyleLibraryStore } from './store'
import {
	type StepProgress,
	type StyleRecord,
	type StyleStepName,
	type StyleStepState,
	stepFailureDetails,
	stepFailureSummary,
	styleRecordFile,
	type UsageRecorder,
} from './types'

/**
 * 画风库命令实现：存储读写、事件发布与分析调度接线；分析逻辑本身
 * （视觉分类、画风描述、样本、试画）在 analysis/*，本文件不含分析逻辑。
 * 契约：`.workflow/evidence/visual-direction/task04/contract.md`。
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

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === 'AbortError' || error.name === 'APIUserAbortError')
	)
}

/**
 * 画风库用量记录（契约 §6）：画风库不属于任何作品，用量行不进任何工程的
 * project.db——那会污染作品的按作品花费统计，还要开一个 runtime 可能
 * 并发写的 SQLite 句柄。落地形态是应用级追加文件
 * `<dataDir>/usage-style-library.jsonl`：一行一条 JSON（timestamp/styleId/
 * kind/model/tokens 或 imageCount/cost），文件在画风目录之外，删画风不删
 * 用量。单行几百字节，appendFile 一次性写（O_APPEND 下单次 write 不撕裂），
 * 不做串行链；写失败 catch 后记日志（仓库惯例，同 desktop 主进程
 * captureWindowState）——creator 跑在没有 unhandledRejection 处理器的
 * utilityProcess 里，放任 reject 会整个杀掉后端进程，而用量只是统计参考，
 * 丢一行绝不能带走在飞的生产与编辑会话，也不能反过来阻塞分析。styleId 经
 * 调用点绑定：runner/重画都知道自己在跑哪个画风。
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

const stepNames = ['classify', 'describe', 'samples', 'trial'] as const

export function registerStyleLibraryCommands(
	registry: Registry,
	deps: StyleLibraryDeps,
) {
	const { dataDir, config, publish, strictReplayOptions } = deps
	const stylesDir = join(dataDir, 'styles')
	const store = createStyleLibraryStore(stylesDir)
	// 用量按画风绑定：jsonl 行带 styleId，runner 与重画各自绑定自己
	// 在跑的画风（契约定稿见 contract.md §6）。
	const bindUsage = createStyleLibraryUsageRecorder(dataDir)
	// 在跑的试画重画（styleId → { controller, promise }）：stopAnalysis
	// 与重复重画/删库都经它 abort 与收尾等待——防止并发试画或删目录竞态。
	const redrawRuns = new Map<
		string,
		{ controller: AbortController; promise: Promise<void> }
	>()

	function toDto(style: StyleRecord): StyleRecord {
		const redrawActive = redrawRuns.has(style.id)
			? ('trial' as const)
			: undefined
		const running = activeAnalysisStep(style.id) ?? redrawActive
		if (!running) return style
		const steps = { ...style.steps }
		if (steps[running].state === 'pending')
			steps[running] = { state: 'running' }
		return {
			...style,
			status: style.status === 'ready' ? 'ready' : 'analyzing',
			steps,
		}
	}

	async function stopRedrawAndWait(styleId: string): Promise<void> {
		const current = redrawRuns.get(styleId)
		if (!current) return
		redrawRuns.delete(styleId)
		current.controller.abort()
		await current.promise.catch(() => {})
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

	function publishProgress(
		styleId: string,
		step: StyleStepName,
		state: StyleStepState,
		update: { detail?: string; imagesDone?: number; imagesTotal?: number } = {},
	) {
		publish({
			scope: 'app',
			scopeId: 'app',
			seq: 0,
			at: new Date().toISOString(),
			event: {
				type: 'styleLibrary.progress',
				payload: {
					styleId,
					step,
					state,
					...(update.detail !== undefined ? { detail: update.detail } : {}),
					...(update.imagesDone !== undefined
						? { imagesDone: update.imagesDone }
						: {}),
					...(update.imagesTotal !== undefined
						? { imagesTotal: update.imagesTotal }
						: {}),
				},
			},
		})
	}

	// 视觉模型连接工厂（reviewer-visual 角色槽位，契约 §6）：按需惰性解析——
	// 配置可能在分析排队期间被创作者改好；解析失败（配置不全）在步骤实现的
	// 使用点抛 invalid_config，这里只做空值/异常传播。
	async function vision(): Promise<TextConnection | undefined> {
		return config.resolveRoleModel('reviewer-visual')
	}

	// 图片渲染句柄工厂（按 signal 造句柄）：samples/trial 出图用。模型/地址
	// 没填时返回 undefined，步骤实现据此把步骤标 failed（needs_attention），
	// 而不是在组装期炸掉命令。signal 直达 imageRenderer——RenderImage 的调用
	// 签名不带 signal，只能在构造期绑；绑定后停止才能中断在飞的付费生成
	// （imageError 把 abort 归成 {code:'cancelled'}，步骤按中断处理）。
	// 用量在这里记（decisions：画风库分析步骤不知道图片模型是哪个）——
	// imageRenderer 内部的 recordImageUsage 依赖 withUsage 的工程上下文，
	// 画风库没有工程，那里的记录是空操作；只在真正出图（'bytes' in result）
	// 时记一行，失败/取消不记。成本记 null：渲染句柄的返回不含端点上报的
	// token 用量，拿不到 imageBatchCost 的定价输入，诚实不猜价。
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
		return style
	})

	registry.register('styleLibrary.uploadReference', async (input) => {
		await store.addReference(input.styleId, {
			fileName: input.fileName,
			bytes: new Uint8Array(Buffer.from(input.bytesBase64, 'base64')),
		})
		// 若此前已做过分类/描述/样本/试画，新增原图必须让未在跑的步回落
		// pending，使「继续分析」出现并把新图纳入分类、描述与后续产物。
		const style = await store.update(input.styleId, (draft) => {
			const needsReset = stepNames.some(
				(name) => draft.steps[name].state !== 'pending',
			)
			if (!needsReset) return
			for (const name of stepNames) {
				if (draft.steps[name].state !== 'running')
					draft.steps[name] = { state: 'pending' }
			}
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
		updateAndPublish(input.styleId, (style) => {
			const reference = style.references.find(
				(entry) => entry.id === input.referenceId,
			)
			if (!reference) notFound('画风库中找不到这张参考图')
			if (input.assetType !== undefined) reference.assetType = input.assetType
			if (input.tags !== undefined) {
				reference.tags =
					input.tags.gender !== undefined || input.tags.age !== undefined
						? input.tags
						: undefined
			}
			if (input.color !== undefined) reference.color = input.color
			// 用户改过分类/标签/彩色标记后为 true：重跑 classify 不再覆盖。
			reference.classificationEdited = true
		}),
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
		// 先停掉可能正在跑的单独试画重画，避免与 runner 并发写同一版试画。
		await stopRedrawAndWait(input.styleId)
		// 开始或继续：只跑非 done 的步骤（failed 归零重跑该步）；已在跑则
		// 幂等返回现状（runner 内部对同一画风只维持一个 run）。ready 的画风
		// 重新分析：状态归零，重新走「四步完成 → review」的迁移。
		const style = await updateAndPublish(input.styleId, (draft) => {
			if (draft.status === 'ready') draft.status = 'analyzing'
			for (const name of stepNames) {
				if (draft.steps[name].state === 'failed')
					draft.steps[name] = { state: 'pending' }
			}
			draft.status = deriveStyleStatus(draft)
		})
		void startAnalysis(runnerDeps(input.styleId), input.styleId).catch(
			(error: unknown) => {
				console.error('style-library analysis failed to start', error)
			},
		)
		return toDto(style)
	})

	registry.register('styleLibrary.stopAnalysis', async (input) => {
		// 立即停止：abort 在跑 controller（分析 runner 的与重画试画的），
		// 被中断的步骤落回 pending（「立即停止，重跑被中断的任务」，
		// decisions 2026-11-20）。重画的 abort 反应是异步的：先把它从
		// 登记处除名（owns() 变 false），它醒来后一个字也不再写——否则
		// 先置 running 后醒来的中断反应会把 pending 覆盖回 running。
		stopAnalysis(input.styleId)
		const redraw = redrawRuns.get(input.styleId)
		if (redraw) {
			redrawRuns.delete(input.styleId)
			redraw.controller.abort()
		}
		// 命令侧与 runner 侧都把 running 落回 pending，两处并存不是冗余：
		// 重画被除名后 owns() 为 false，它的中断反应一个字也不再写——若
		// 命令侧不归零，重画写下的 running 会永远留在盘上（只能等启动
		// 扫描兜）；分析 run 的中断反应虽然会自己归零，但那是异步的，
		// 本命令要立即返回停后的快照——不在这里归零，调用方读到的就是
		// 已停止却仍写着 running 的陈旧状态。两边的写都是幂等的 pending。
		return updateAndPublish(input.styleId, (draft) => {
			for (const name of stepNames) {
				if (draft.steps[name].state === 'running')
					draft.steps[name] = { state: 'pending' }
			}
			draft.status = deriveStyleStatus(draft)
		})
	})

	registry.register('styleLibrary.confirmSamples', async (input) => {
		// 逐张确认/弃用样本；弃用样本条目移除、文件删除（契约 §3）。
		const deletions: string[] = []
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
			// 全部样本都被弃用且没有任何待确认/已确认样本留下时，把 samples 步
			// 回落 pending，避免样式死锁在无法确认入库的 review 态。
			const hasRemainingSamples = draft.references.some(
				(entry) =>
					entry.origin === 'sample' && entry.sampleStatus !== 'discarded',
			)
			if (!hasRemainingSamples) {
				draft.steps.samples = { state: 'pending' }
				if (draft.status === 'ready') draft.status = 'analyzing'
			}
			draft.status = deriveStyleStatus(draft)
		})
		for (const file of deletions) {
			await rm(store.referenceFilePath(input.styleId, file), { force: true })
		}
		publishChanged(input.styleId)
		return toDto(style)
	})

	registry.register('styleLibrary.redrawTrial', async (input) => {
		const current = await store.get(input.styleId)
		if (
			current.steps.classify.state !== 'done' ||
			current.steps.describe.state !== 'done' ||
			current.steps.samples.state !== 'done'
		) {
			throw {
				code: 'invalid_state',
				message: '请先完成前面的分析步骤，再重画试画',
			}
		}
		// 若 runner 正在跑试画，先停并等其收尾再重画，避免并发写同一版试画。
		await stopAnalysisAndWait(input.styleId)
		// 用当前（或新写入的）生成描述重画试画一男一女；trial 步由本次运行
		// 重新走 running → done。已确认入库（ready）的画风重画后回到 review
		// 前置状态——新版本要再次 confirmTrial 才入库。
		const style = await updateAndPublish(input.styleId, (draft) => {
			if (input.generatedDescription !== undefined)
				draft.generatedDescription = input.generatedDescription
			if (draft.status === 'ready') draft.status = 'analyzing'
			draft.steps.trial = { state: 'running' }
			draft.status = deriveStyleStatus(draft)
		})
		void runTrialRedraw(input.styleId).catch((error) => {
			console.error('style-library trial redraw failed', error)
		})
		return toDto(style)
	})

	function runTrialRedraw(styleId: string): Promise<void> {
		// 重画 controller 登记在本模块的 Map 里：stopAnalysis 的「立即停止」
		// 语义同样盖到重画（trial 是四步之一）；幂等——同一画风同时在跑的
		// 重画只有这一个，重复触发先 abort 旧的、等旧的收尾后再画新的。
		const previous = redrawRuns.get(styleId)
		if (previous) {
			redrawRuns.delete(styleId)
			previous.controller.abort()
		}
		const controller = new AbortController()
		const owns = () => redrawRuns.get(styleId)?.controller === controller
		const entry = { controller, promise: Promise.resolve() }
		redrawRuns.set(styleId, entry)
		const promise = (async () => {
			if (previous) await previous.promise.catch(() => {})
			if (!owns() || controller.signal.aborted) return
			await store.update(styleId, (draft) => {
				draft.steps.trial = { state: 'running' }
				if (draft.status !== 'ready') draft.status = deriveStyleStatus(draft)
			})
			publishProgress(styleId, 'trial', 'running')
			publishChanged(styleId)
			const recordUsage = bindUsage(styleId)
			try {
				await redrawTrial({
					styleId,
					store,
					signal: controller.signal,
					vision: await vision(),
					render: await render(controller.signal, recordUsage),
					progress: (update: Parameters<StepProgress>[0]) =>
						publishProgress(styleId, 'trial', 'running', update),
					recordUsage,
				})
				if (!owns()) return
				await store.update(styleId, (draft) => {
					draft.steps.trial = { state: 'done' }
					draft.status = deriveStyleStatus(draft)
				})
				publishProgress(styleId, 'trial', 'done')
			} catch (error) {
				if (!owns()) return
				if (isAbortError(error) || controller.signal.aborted) {
					await store.update(styleId, (draft) => {
						draft.steps.trial = { state: 'pending' }
						if (draft.status !== 'ready')
							draft.status = deriveStyleStatus(draft)
					})
					publishProgress(styleId, 'trial', 'pending')
				} else {
					const detail = stepFailureSummary(error)
					const details = stepFailureDetails(error)
					await store.update(styleId, (draft) => {
						draft.steps.trial = {
							state: 'failed',
							error: detail,
							...(details?.length ? { details } : {}),
						}
						draft.status = deriveStyleStatus(draft)
					})
					publishProgress(styleId, 'trial', 'failed', { detail })
				}
			} finally {
				if (owns()) {
					redrawRuns.delete(styleId)
					publishChanged(styleId)
				}
			}
		})()
		entry.promise = promise
		return promise
	}
	registry.register('styleLibrary.confirmTrial', async (input) =>
		updateAndPublish(input.styleId, (style) => {
			// 确认入库的前置（契约 §2/§3）：四步全部跑完；无论 samples 还是
			// originals 模式，都至少有一张已确认样本（originals 模式导出作品包
			// 不带原图，导入新工程后靠已确认样本与描述继续出图）。样本确认
			// 只是这道入库门槛——它不再是 review 状态的门。
			const blockers = styleConfirmBlockers(style)
			if (blockers.includes('unfinished_analysis'))
				throw {
					code: 'invalid_state',
					message: '分析还没有跑完，等四步全部完成后再确认入库',
				}
			if (blockers.includes('no_confirmed_sample'))
				throw {
					code: 'invalid_state',
					message: '还没有确认任何样本，先在样本区挑出要保留的样本再确认入库',
				}
			if (input.generatedDescription !== undefined)
				style.generatedDescription = input.generatedDescription
			// 确认入库：版本 +1、状态 ready（契约 §3）。
			style.version += 1
			style.status = 'ready'
		}),
	)

	registry.register('styleLibrary.setReferenceMode', async (input) =>
		updateAndPublish(input.styleId, (style) => {
			style.referenceMode = input.mode
			style.status = deriveStyleStatus(style)
		}),
	)

	registry.register('styleLibrary.deleteStyle', async (input) => {
		// 先停并等待在跑分析与试画重画收尾，再动目录。
		await stopAnalysisAndWait(input.styleId)
		await stopRedrawAndWait(input.styleId)
		const directory = await store.remove(input.styleId)
		if (input.trash) {
			// 回收站语义（契约 §1）：明确要进回收站而没有回收站/回收站失败
			// 时拒绝并报告——抛错在移除动作之前，目录原样留在 userData，
			// 画风还在库里；输出类型里 removed 恒为 true，所以拒绝只能抛错。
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
		// trash 缺省/false：目录在 userData 里（应用自己的数据，不是创作者
		// 的工程文件夹），忘掉不删就成孤儿垃圾——直接彻底删除。
		await rm(directory, { recursive: true, force: true })
		publishChanged(input.styleId)
		return { removed: true as const, trashed: false }
	})

	registry.register('styleLibrary.readFile', async (input) => {
		// file 必须落在该 style 目录内（契约 §3），越界由 store 抛 not_found。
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

	// 启动扫描恢复（契约 §2/§6）：进程重启时被打断的分析自动补跑——
	// 「失败只补没完成的部分」。中断信号是落盘原文里的 running：store 读侧
	// 会把 running 回落成 pending（内存视图），但文件原文在崩溃瞬间仍写着
	// running，这里读原文判断。绝不能用「有非 done 步」当信号：新建画风
	// 不自动开始分析（契约 §3），全 pending 是初始状态，误扫会在用户
	// 从没点过开始时白烧接口费用。failed 不自动补跑（配置错误要用户先
	// 修，重跑是 startAnalysis 的本分）。runner 内部幂等，同一画风同时
	// 在跑只会有一个 run。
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
				if (!styleRecordFile.check(parsed)) continue
				const interrupted = stepNames.some(
					(name) => parsed.steps[name].state === 'running',
				)
				if (!interrupted) continue
				void resumeAnalysis(runnerDeps(parsed.id), parsed.id).catch(
					(error: unknown) => {
						console.error(`style-library resume failed for ${parsed.id}`, error)
					},
				)
			}
		} catch (error) {
			console.error('style-library startup scan failed', error)
		}
	})()
}
