import type { EventEnvelope } from '../../contract'
import type { TextConnection } from '../../models/text'
import type { RenderImage } from '../../pipeline/art/production'
import type { StyleLibraryStore } from '../store'
import type {
	StepContext,
	StepRunner,
	StyleStepName,
	StyleStepState,
	UsageRecorder,
} from '../types'
import { runClassify } from './classify'
import { runDescribe } from './describe'
import { runSamples } from './samples'
import { runTrial } from './trial'

/**
 * 画风库分析编排：classify → describe → samples → trial 四步顺序执行。
 * 契约：`.workflow/evidence/visual-direction/task04/contract.md` §6。
 *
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
	render: (signal: AbortSignal) => Promise<RenderImage | undefined>
	publish: (envelope: EventEnvelope) => void
	recordUsage: UsageRecorder
}

const stepOrder: readonly StyleStepName[] = [
	'classify',
	'describe',
	'samples',
	'trial',
]

const stepRunners: Record<StyleStepName, StepRunner> = {
	classify: runClassify,
	describe: runDescribe,
	samples: runSamples,
	trial: runTrial,
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === 'AbortError' || error.name === 'APIUserAbortError')
	)
}

/**
 * 派生状态（与 commands.ts 的 deriveStatus 同规则；runner 不能依赖
 * commands.ts——依赖方向相反——因此这里保留一份相同实现）：任一步
 * failed → needs_attention；四步全 done 且 samples 模式存在已确认样本
 * （或 originals 模式）→ review；其余 analyzing。ready 不由 runner 进入
 * （只有 confirmTrial 命令能确认入库），已在 ready 的画风重跑分析时
 * 由命令层先行归零。
 */
function deriveStatus(style: {
	status: string
	referenceMode: string
	steps: Record<string, { state: string }>
	references: { origin: string; sampleStatus?: string }[]
}): 'analyzing' | 'review' | 'needs_attention' {
	const steps = Object.values(style.steps)
	if (steps.some((step) => step.state === 'failed')) return 'needs_attention'
	if (
		steps.every((step) => step.state === 'done') &&
		(style.referenceMode === 'originals' ||
			style.references.some(
				(reference) =>
					reference.origin === 'sample' &&
					reference.sampleStatus === 'confirmed',
			))
	)
		return 'review'
	return 'analyzing'
}

type LiveRun = {
	controller: AbortController
	promise: Promise<void>
}

// 在跑的 run（styleId → controller/promise）。模块级 Map：runner 与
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
	controller: AbortController,
): Promise<void> {
	const { store, signal } = { store: deps.store, signal: controller.signal }
	const owns = () => liveRuns.get(styleId)?.controller === controller
	for (const step of stepOrder) {
		if (signal.aborted) break
		// 只跑非 done 的步：resume 的「只补没完成的部分」在步级由这里
		// 保证，步内条目级跳过由各步实现自己查 references/trials。
		const current = await store.get(styleId)
		if (current.steps[step].state === 'done') continue
		if (!owns()) return
		await store.update(styleId, (draft) => {
			draft.steps[step] = { state: 'running' }
		})
		publishEvent(deps, styleId, step, 'running')
		publishChanged(deps, styleId)
		const ctx: StepContext = {
			styleId,
			store,
			signal,
			vision: await deps.vision(),
			render: await deps.render(signal),
			progress: (update) =>
				publishEvent(deps, styleId, step, 'running', update),
			recordUsage: deps.recordUsage,
		}
		try {
			await stepRunners[step](ctx)
		} catch (error) {
			if (!owns()) return
			if (isAbortError(error) || signal.aborted) {
				// 中断不是失败：落回 pending 等重跑，已落盘的步内产物保留，
				// 重跑时各步实现按条目跳过已完成的。
				await store.update(styleId, (draft) => {
					draft.steps[step] = { state: 'pending' }
				})
				publishEvent(deps, styleId, step, 'pending')
				publishChanged(deps, styleId)
				return
			}
			const detail = error instanceof Error ? error.message : String(error)
			await store.update(styleId, (draft) => {
				draft.steps[step] = { state: 'failed', error: detail }
				const derived = deriveStatus(draft)
				if (draft.status !== 'ready') draft.status = derived
			})
			publishEvent(deps, styleId, step, 'failed', { detail })
			publishChanged(deps, styleId)
			// 一步失败，后续步不跑；已完成的步保持 done。
			return
		}
		if (!owns()) return
		// 步实现自己在产物落盘后写 done；这里补写是双保险（幂等），
		// 同时推进派生状态——四步全部 done 后风格转入 review。
		await store.update(styleId, (draft) => {
			if (draft.steps[step].state === 'running')
				draft.steps[step] = { state: 'done' }
			const derived = deriveStatus(draft)
			if (draft.status !== 'ready') draft.status = derived
		})
		publishEvent(deps, styleId, step, 'done')
		publishChanged(deps, styleId)
	}
}

function launch(deps: RunnerDeps, styleId: string): Promise<void> {
	const live = liveRuns.get(styleId)
	if (live) return live.promise
	const controller = new AbortController()
	const promise = runPipeline(deps, styleId, controller)
		.catch((error: unknown) => {
			// 编排层自身的异常（步实现之外，例如 store 读取失败）：整条
			// 流水线没有落点，只记日志——步状态保持原样等下次重跑。
			console.error(`style-library analysis run failed for ${styleId}`, error)
		})
		.finally(() => {
			if (liveRuns.get(styleId)?.controller === controller)
				liveRuns.delete(styleId)
		})
	liveRuns.set(styleId, { controller, promise })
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
 * 立即停止：abort 在跑 run。被中断步的 pending 归零由 run 自己的
 * 中断反应异步完成；没有 run 时是空操作（stopAnalysis 同时被
 * deleteStyle 等命令调用）。
 */
export function stopAnalysis(styleId: string): void {
	liveRuns.get(styleId)?.controller.abort()
}
