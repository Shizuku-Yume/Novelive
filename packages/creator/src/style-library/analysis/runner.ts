import { AgentRuntimeError } from '../../agent-runtime'
import type { EventEnvelope } from '../../contract'
import type { RenderImage, TextConnection } from '../../models'
import { deriveStyleStatus } from '../status'
import type { StyleLibraryStore } from '../store'
import type {
	StepContext,
	StepRunner,
	StyleRenderReceipt,
	StyleStepName,
	StyleStepState,
	UsageRecorder,
} from '../types'
import { stepFailureDetails, stepFailureSummary } from '../types'
import { runClassify } from './classify'
import { runDescribe } from './describe'
import { runSamples } from './samples'

/**
 * 画风库分析编排：classify → describe → samples 三步顺序执行。
 * 契约：`.workflow/evidence/visual-direction/task04/contract.md` §6。
 * - 一步一态（pending/running/done/failed）落在 style.json 的 steps 上；
 *   runner 只写 running 与失败/中断的归零，done 由各步实现自己在
 *   全部产物落盘后写（与 classify/describe 既有做法一致）。
 * - 「立即停止」：stopAnalysis abort 在跑的 controller；被中断的步
 *   落回 pending（「立即停止，重跑被中断的任务」，decisions 2026-11-20），
 *   不算失败。
 * - 失败：该步标 failed 并记错误，后续步不跑；已完成步的产物保留，
 *   重跑只补没完成的部分（步级幂等 + 步内条目级跳过由各步实现）。
 * - 幂等：同一画风同时在跑的 run 只有一个；重复 start/resume 返回
 *   在跑 run 的同一个 promise，不产生第二次分析。
 * - 进程重启的恢复由 commands.ts 的启动扫描做（落盘里 running 已被
 *   读侧回落为 pending，resume 接上即可）。
 */

export type RunnerDeps = {
	store: StyleLibraryStore
	vision: () => Promise<TextConnection | undefined>
	// render 是按 signal 构造句柄的工厂：RenderImage 的调用签名
	// (prompt, refs, size, transparent) 不带 signal，而 signal 是进 SDK
	// 请求的唯一中断通道——每个 run 开始/每步开工时用本次 run 的
	// signal 现造句柄，停止才能把在飞的付费生成断在传输层。
	render: (
		signal: AbortSignal,
		receipt?: StyleRenderReceipt,
	) => Promise<RenderImage | undefined>
	imageConcurrency: () => Promise<number>
	publish: (envelope: EventEnvelope) => void
	recordUsage: UsageRecorder
}

type Receipt = { clear: () => Promise<void>; release: () => void }

const stepOrder: readonly StyleStepName[] = ['classify', 'describe', 'samples']

const stepRunners: Record<StyleStepName, StepRunner> = {
	classify: runClassify,
	describe: runDescribe,
	samples: runSamples,
}
function isAbortError(error: unknown): boolean {
	return (
		(error instanceof AgentRuntimeError && error.code === 'aborted') ||
		(error instanceof Error &&
			(error.name === 'AbortError' || error.name === 'APIUserAbortError'))
	)
}

type LiveRun = {
	controller: AbortController
	promise: Promise<void>
	activeStep?: StyleStepName
}

// 在跑的 run（styleId → controller/promise/activeStep）。模块级 Map：runner 与
// commands 在同一进程，stopAnalysis 不持 deps，凭 styleId 找到在跑 run。
const liveRuns = new Map<string, LiveRun>()

function publishEvent(
	deps: RunnerDeps,
	styleId: string,
	step: StyleStepName,
	state: StyleStepState,
	update: { detail?: string; imagesDone?: number; imagesTotal?: number } = {},
) {
	deps.publish({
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

function publishChanged(deps: RunnerDeps, styleId: string) {
	deps.publish({
		scope: 'app',
		scopeId: 'app',
		seq: 0,
		at: new Date().toISOString(),
		event: { type: 'styleLibrary.changed', payload: { styleId } },
	})
}

async function runPipeline(
	deps: RunnerDeps,
	styleId: string,
	run: LiveRun,
): Promise<void> {
	const { controller } = run
	const { store, signal } = { store: deps.store, signal: controller.signal }
	const owns = () => liveRuns.get(styleId)?.controller === controller
	if (signal.aborted || !owns()) return
	// 进循环前先收敛一次派生状态：三步早已全 done 的画风（比如规则调整
	// 前落盘的 analyzing）不会再有任何一步进 running，循环里没有任何
	const before = await store.get(styleId)
	const converged = await store.update(styleId, (draft) => {
		const derived = deriveStyleStatus(draft)
		if (draft.status !== 'ready') draft.status = derived
	})
	if (converged.status !== before.status) publishChanged(deps, styleId)
	for (const step of stepOrder) {
		if (signal.aborted || !owns()) break
		// 只跑非 done 的步：resume 的「只补没完成的部分」在步级由这里
		// 保证，步内条目级跳过由各步实现自己查 references/trials。
		const current = await store.get(styleId)
		if (current.steps[step].state === 'done') continue
		if (!owns()) return
		run.activeStep = step
		await store.update(styleId, (draft) => {
			draft.steps[step] = { state: 'running' }
			if (draft.status !== 'ready') draft.status = deriveStyleStatus(draft)
		})
		publishEvent(deps, styleId, step, 'running')
		publishChanged(deps, styleId)
		// 每张图各有一份付费凭据，几张同时画也不会互相覆盖。
		const receipts = new Set<Receipt>()
		let shown: number | undefined = 0
		const delivered = new Map<Buffer, Receipt>()
		const ctx: StepContext = {
			styleId,
			store,
			signal,
			vision: await deps.vision(),
			render:
				(await deps.render(signal)) &&
				(async (...input) => {
					let receipt: Receipt | undefined
					const draw = await deps.render(signal, (clear, release) => {
						receipt = { clear, release }
						receipts.add(receipt)
					})
					if (!draw) throw new Error('图片模型未配置')
					const result = await draw(...input)
					if (receipt && 'bytes' in result) delivered.set(result.bytes, receipt)
					return result
				}),
			imageConcurrency: await deps.imageConcurrency(),
			async commitImageDelivery(bytes) {
				const receipt = delivered.get(bytes)
				if (!receipt) return
				try {
					await receipt.clear()
				} catch (error) {
					console.error('Could not clear a committed sample checkpoint', error)
				} finally {
					receipt.release()
					receipts.delete(receipt)
					delivered.delete(bytes)
				}
			},
			progress: (update) => {
				publishEvent(deps, styleId, step, 'running', update)
				// 分好一张、画好一张就让界面看到一张，不等整步做完。
				if (update.imagesDone !== shown) publishChanged(deps, styleId)
				shown = update.imagesDone
			},
			recordUsage: deps.recordUsage,
		}
		try {
			await stepRunners[step](ctx)
		} catch (error) {
			if (owns()) run.activeStep = undefined
			if (!owns()) return
			if (isAbortError(error) || signal.aborted) {
				// 中断不是失败：落回 pending 等重跑，已落盘的步内产物保留，
				// 重跑时各步实现按条目跳过已完成的。
				await store.update(styleId, (draft) => {
					draft.steps[step] = { state: 'pending' }
					if (draft.status !== 'ready') draft.status = deriveStyleStatus(draft)
				})
				publishEvent(deps, styleId, step, 'pending')
				publishChanged(deps, styleId)
				return
			}
			const detail = stepFailureSummary(error)
			const details = stepFailureDetails(error)
			await store.update(styleId, (draft) => {
				draft.steps[step] = {
					state: 'failed',
					error: detail,
					...(details?.length ? { details } : {}),
				}
				const derived = deriveStyleStatus(draft)
				if (draft.status !== 'ready') draft.status = derived
			})
			publishEvent(deps, styleId, step, 'failed', { detail })
			publishChanged(deps, styleId)
			// 一步失败，后续步不跑；已完成的步保持 done。
			return
		} finally {
			for (const receipt of receipts) receipt.release()
		}
		if (owns()) run.activeStep = undefined
		if (!owns()) return
		// 步实现自己在产物落盘后写 done；这里补写是双保险（幂等），
		// 同时推进派生状态——三步全部 done 后风格转入 review。
		await store.update(styleId, (draft) => {
			if (draft.steps[step].state === 'running')
				draft.steps[step] = { state: 'done' }
			const derived = deriveStyleStatus(draft)
			if (draft.status !== 'ready') draft.status = derived
		})
		publishEvent(deps, styleId, step, 'done')
		publishChanged(deps, styleId)
	}
}

function launch(deps: RunnerDeps, styleId: string): Promise<void> {
	const live = liveRuns.get(styleId)
	if (live && !live.controller.signal.aborted) return live.promise
	const previous = live?.promise
	const controller = new AbortController()
	const run: LiveRun = { controller, promise: Promise.resolve() }
	liveRuns.set(styleId, run)
	const promise = (async () => {
		if (previous) await previous.catch(() => {})
		if (liveRuns.get(styleId)?.controller !== controller) return
		await runPipeline(deps, styleId, run)
	})()
		.catch((error: unknown) => {
			// 编排层自身的异常（步实现之外，例如 store 读取失败）：整条
			// 流水线没有落点，只记日志——步状态保持原样等下次重跑。
			console.error(`style-library analysis run failed for ${styleId}`, error)
		})
		.finally(() => {
			if (liveRuns.get(styleId)?.controller === controller)
				liveRuns.delete(styleId)
		})
	run.promise = promise
	return promise
}

/**
 * 开始分析：只跑非 done 的步。同一画风已在跑则幂等返回在跑 run 的
 * promise——不重复分析。失败/中断后的重跑由命令层先把 failed 归零
 * 再调本函数。
 */
export function startAnalysis(
	deps: RunnerDeps,
	styleId: string,
): Promise<void> {
	return launch(deps, styleId)
}

/**
 * 继续分析：与 startAnalysis 同一实现（步级跳过 done、步内跳过已成品
 * 使「继续」天然成立）。单列出口是为了契约语义清晰，也让启动扫描的
 * 调用点读起来是恢复而非新开。
 */
export function resumeAnalysis(
	deps: RunnerDeps,
	styleId: string,
): Promise<void> {
	return launch(deps, styleId)
}

/**
 * 查询当前进程内是否有分析任务尚未结束（含正在中止收尾的 run，供与试画互斥）。
 */
export function isAnalysisBusy(styleId: string): boolean {
	return liveRuns.has(styleId)
}

export function isAnalysisRunning(styleId: string): boolean {
	const live = liveRuns.get(styleId)
	return Boolean(live && !live.controller.signal.aborted)
}
export function activeAnalysisStep(styleId: string): StyleStepName | undefined {
	const live = liveRuns.get(styleId)
	if (!live || live.controller.signal.aborted) return undefined
	return live.activeStep
}

/**
 * 立即停止：abort 在跑 run。被中断步的 pending 归零由 run 自己的
 * 中断反应异步完成；没有 run 时是空操作（stopAnalysis 同时被
 * deleteStyle 等命令调用）。
 */
export function stopAnalysis(styleId: string): void {
	liveRuns.get(styleId)?.controller.abort()
}

/** 立即停止并等待当前在跑 run 收尾（供删库与试画切换串行化）。 */
export async function stopAnalysisAndWait(styleId: string): Promise<void> {
	const live = liveRuns.get(styleId)
	if (!live) return
	live.controller.abort()
	await live.promise.catch(() => {})
}
