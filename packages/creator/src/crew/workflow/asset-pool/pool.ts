import { AsyncLocalStorage } from 'node:async_hooks'
import {
	type ConcurrencyPool,
	createConcurrencyPool,
} from '../../../agent-runtime'
import {
	type AssetCardLabelNames,
	assetCardLabelNamesFromBible,
	assetDisplayLabel,
	createAssetCandidateGroup,
	DomainAssetError,
} from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import { unverifiedImageRequests } from '../../../domain/execution'
import { type DomainProject, DomainProjectError } from '../../../domain/project'
import { executeAssetTask } from './attempts'
import { detectCyclicAssets } from './cycles'
import type {
	AssetPoolConcurrencyTracker,
	AssetTaskExecutionContext,
} from './executor'
import { fallbackToPlaceholder } from './placeholder'
import { findOrCreateAssetSessions } from './sessions'
import { sanitizeChineseFeedback } from './shared'
import {
	type AssetPoolBatchResult,
	type AssetPoolRunOptions,
	type AssetPoolSessions,
	type AssetPoolTask,
	type AssetPoolTaskResult,
	DEFAULT_ASSET_POOL_CONCURRENCY,
} from './types'

const targetLock = (workId: string, id: string) => `image-asset:${workId}:${id}`
const chainLock = (workId: string, id: string) => `image-chain:${workId}:${id}`

export class ConcurrentAssetPool {
	private readonly defaultConcurrency: number
	private readonly sharedPool: ConcurrencyPool
	private readonly readConcurrency?: () => Promise<number | undefined>
	private readonly busyPainters = new Set<string>()

	constructor(
		concurrencyOrOptions:
			| number
			| {
					concurrency?: number
					readConcurrency?: () => Promise<number | undefined>
			  } = DEFAULT_ASSET_POOL_CONCURRENCY,
	) {
		const requested =
			typeof concurrencyOrOptions === 'number'
				? concurrencyOrOptions
				: (concurrencyOrOptions.concurrency ?? DEFAULT_ASSET_POOL_CONCURRENCY)
		if (typeof concurrencyOrOptions !== 'number')
			this.readConcurrency = concurrencyOrOptions.readConcurrency
		this.defaultConcurrency = requested
		this.sharedPool = createConcurrencyPool(requested)
	}

	private async configure(concurrency?: number) {
		this.sharedPool.setLimit(
			(await this.readConcurrency?.()) ??
				concurrency ??
				this.defaultConcurrency,
		)
	}

	// 流水线的 art_paint 已在 runBatch 的槽位内，仅手动画师从这里领槽。
	async runManual<T>(
		project: DomainProject,
		workId: string,
		assetId: string,
		baseAssetId: string | undefined,
		draw: () => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		const target = targetLock(workId, assetId)
		if (project.locks.isLocked(target))
			throw new DomainProjectError(
				'conflict',
				'这张画面已在绘制中，请勿重复发起。',
			)
		return project.locks.withLocks(
			[target, chainLock(workId, baseAssetId ?? assetId)],
			async () => {
				signal?.throwIfAborted()
				if (
					baseAssetId &&
					unverifiedImageRequests(project, workId).has(baseAssetId)
				)
					throw new DomainProjectError(
						'conflict',
						'基准图请求尚未核实，不能绘制差分。',
					)
				await this.configure()
				return this.sharedPool.run(AsyncLocalStorage.bind(draw), { signal })
			},
		)
	}

	async runBatch(
		requested: readonly AssetPoolTask[],
		options: AssetPoolRunOptions,
	): Promise<AssetPoolBatchResult> {
		if (requested.length === 0) {
			return {
				results: new Map(),
				orderedResults: [],
				approvedAssetIds: [],
				placeholderAssetIds: [],
				abortedAssetIds: [],
				unsupportedAssetIds: [],
				needsAttention: false,
				peakConcurrency: 0,
				startedOrder: [],
				completedOrder: [],
			}
		}

		const { project, workId, signal } = options
		const workRecord = project.store.getWork(workId)
		const volumeId = options.volumeId ?? workRecord?.volumeId ?? 'vol-1'

		const assetNames: AssetCardLabelNames = assetCardLabelNamesFromBible(
			await resolveInheritedBible(project, {
				level: 'work',
				volumeId,
				workId,
			}),
		)
		const labelAsset = (assetId: string): string =>
			assetDisplayLabel(assetId, assetNames)
		await this.configure(options.concurrency)
		const taskByAssetId = new Map(requested.map((task) => [task.assetId, task]))
		const tasks = [...taskByAssetId.values()]
		const cyclicAssets = detectCyclicAssets(tasks)
		const deferredByAssetId = new Map(
			tasks.map((task) => [
				task.assetId,
				Promise.withResolvers<AssetPoolTaskResult>(),
			]),
		)

		const getSessions = (task: AssetPoolTask) =>
			findOrCreateAssetSessions(project, workId, task, signal)

		const tracker: AssetPoolConcurrencyTracker = {
			inFlight: 0,
			peakConcurrency: 0,
			startedOrder: [],
		}
		const completedOrder: string[] = []
		const results = new Map<string, AssetPoolTaskResult>()

		const groupId = createAssetCandidateGroup(project, workId, [
			...taskByAssetId.keys(),
		])
		const executionContext: AssetTaskExecutionContext = {
			groupId,
			project,
			workId,
			volumeId,
			signal,
			options,
			tracker,
		}

		const settleResult = async (
			task: AssetPoolTask,
			result: AssetPoolTaskResult,
		): Promise<AssetPoolTaskResult> => {
			results.set(task.assetId, result)
			completedOrder.push(task.assetId)
			deferredByAssetId.get(task.assetId)?.resolve(result)
			await options.onTaskComplete?.(result)
			return result
		}

		const runSingleTaskInner = async (
			task: AssetPoolTask,
		): Promise<AssetPoolTaskResult> => {
			const assetLabel = labelAsset(task.assetId)
			const settle = (result: AssetPoolTaskResult) => settleResult(task, result)

			if (signal?.aborted) {
				return settle({
					assetId: task.assetId,
					kind: task.kind,
					status: 'aborted',
					needsAttention: false,
					attempts: 0,
					baseAssetId: task.baseAssetId,
				})
			}

			if (cyclicAssets.has(task.assetId)) {
				const { painterSession } = await getSessions(task)
				const fallbackResult = await fallbackToPlaceholder({
					project,
					workId,
					volumeId,
					task,
					painterSession,
					assetLabel,
					attempts: 0,
					signal,
					reason: `资产「${assetLabel}」存在循环基准依赖，无法自动绘制。`,
				})
				return settle(fallbackResult)
			}

			// Base-before-variant ordering BEFORE claiming a pool slot so variants never deadlock the pool.
			if (task.baseAssetId) {
				const baseDeferred = deferredByAssetId.get(task.baseAssetId)
				if (baseDeferred) {
					const baseResult = await baseDeferred.promise
					if (signal?.aborted || baseResult.status === 'aborted') {
						return settle({
							assetId: task.assetId,
							kind: task.kind,
							status: 'aborted',
							needsAttention: false,
							attempts: 0,
							baseAssetId: task.baseAssetId,
						})
					}
					if (baseResult.status === 'unsupported') {
						return settle({
							assetId: task.assetId,
							kind: task.kind,
							status: 'unsupported',
							needsAttention: true,
							attempts: 0,
							lastFeedback: `基准资产「${labelAsset(task.baseAssetId)}」不受当前模型支持，已跳过衍生资产绘制。`,
							baseAssetId: task.baseAssetId,
						})
					}
					if (
						baseResult.status === 'needs_attention' ||
						(baseResult.status === 'approved' &&
							project.store.getAsset(workId, task.baseAssetId)?.status !==
								'drawn')
					) {
						return settle({
							assetId: task.assetId,
							kind: task.kind,
							status: 'needs_attention',
							needsAttention: true,
							attempts: 0,
							baseAssetId: task.baseAssetId,
							lastFeedback: `基准资产「${labelAsset(task.baseAssetId)}」尚未核实或采用，请先处理基准图。`,
						})
					}
					if (baseResult.status !== 'approved') {
						const { painterSession } = await getSessions(task)
						const fallbackResult = await fallbackToPlaceholder({
							project,
							workId,
							volumeId,
							task,
							painterSession,
							assetLabel,
							attempts: 0,
							reason: `基准资产「${labelAsset(task.baseAssetId)}」未能通过验收，衍生资产已暂落占位图。`,
							signal,
						})
						return settle(fallbackResult)
					}
				} else {
					const existingBase = project.store.getAsset(workId, task.baseAssetId)
					if (existingBase?.status !== 'drawn') {
						const { painterSession } = await getSessions(task)
						const fallbackResult = await fallbackToPlaceholder({
							project,
							workId,
							volumeId,
							task,
							painterSession,
							assetLabel,
							attempts: 0,
							reason: `基准资产「${labelAsset(task.baseAssetId)}」尚未完成绘制并定稿，衍生资产无法继续生成。`,
							signal,
						})
						return settle(fallbackResult)
					}
				}
			}

			if (signal?.aborted) {
				return settle({
					assetId: task.assetId,
					kind: task.kind,
					status: 'aborted',
					needsAttention: false,
					attempts: 0,
					baseAssetId: task.baseAssetId,
				})
			}

			// 同一基准的差分先排队，再占共享槽。独立造型和同章插画各自持有会话对。
			return project.locks
				.withLock(chainLock(workId, task.baseAssetId ?? task.assetId), () =>
					runInPool(task, assetLabel),
				)
				.then(settle)
		}

		const runInPool = async (
			task: AssetPoolTask,
			assetLabel: string,
		): Promise<AssetPoolTaskResult> => {
			let sessions: AssetPoolSessions | undefined
			let taskOutcome: AssetPoolTaskResult
			try {
				taskOutcome = await this.sharedPool.run(
					AsyncLocalStorage.bind(async () => {
						sessions = await findOrCreateAssetSessions(
							project,
							workId,
							task,
							signal,
							this.busyPainters,
						)
						return executeAssetTask(
							executionContext,
							task,
							sessions.painterSession,
							sessions.supervisorSession,
							assetLabel,
						)
					}),
					{ signal, priority: task.priority },
				)
			} catch (error) {
				if (!sessions) throw error
				const { painterSession, supervisorSession } = sessions
				if (signal?.aborted) {
					taskOutcome = {
						assetId: task.assetId,
						kind: task.kind,
						status: 'aborted',
						needsAttention: false,
						attempts: 0,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				} else if (
					error instanceof DomainAssetError &&
					(error.code === 'candidate_stale' ||
						error.code === 'candidate_closed')
				) {
					taskOutcome = {
						assetId: task.assetId,
						kind: task.kind,
						status: 'needs_attention',
						needsAttention: true,
						attempts: 1,
						lastFeedback: error.message,
						baseAssetId: task.baseAssetId,
						painterSessionId: painterSession.sessionId,
						supervisorSessionId: supervisorSession.sessionId,
					}
				} else {
					const fallbackResult = await fallbackToPlaceholder({
						project,
						workId,
						volumeId,
						task,
						painterSession,
						assetLabel,
						attempts: 0,
						reason: sanitizeChineseFeedback(
							error instanceof Error ? error.message : String(error),
							'任务执行异常，已暂落占位图。',
						),
						signal,
					})
					taskOutcome = {
						...fallbackResult,
						supervisorSessionId: supervisorSession.sessionId,
					}
				}
			} finally {
				if (sessions)
					this.busyPainters.delete(sessions.painterSession.sessionId)
			}
			return taskOutcome
		}

		const blocked = unverifiedImageRequests(project, workId)
		const runSingleTask = async (
			task: AssetPoolTask,
		): Promise<AssetPoolTaskResult> => {
			const target = targetLock(workId, task.assetId)

			if (
				!signal?.aborted &&
				(project.locks.isLocked(target) ||
					blocked.has(task.assetId) ||
					(task.baseAssetId && blocked.has(task.baseAssetId)))
			) {
				return settleResult(task, {
					assetId: task.assetId,
					kind: task.kind,
					status: 'needs_attention',
					needsAttention: true,
					attempts: 0,
					baseAssetId: task.baseAssetId,
					lastFeedback: '画面正在绘制或有关请求尚未核实，本次未重复发起。',
				})
			}

			try {
				return await project.locks.withLock(target, () =>
					runSingleTaskInner(task),
				)
			} catch (error) {
				if (!signal?.aborted) {
					throw error
				}
				return settleResult(task, {
					assetId: task.assetId,
					kind: task.kind,
					status: 'aborted',
					needsAttention: false,
					attempts: 0,
					baseAssetId: task.baseAssetId,
				})
			}
		}

		const orderedResults = await Promise.all(tasks.map(runSingleTask))

		const approvedAssetIds: string[] = []
		const placeholderAssetIds: string[] = []
		const abortedAssetIds: string[] = []
		const unsupportedAssetIds: string[] = []
		let needsAttention = false

		for (const item of orderedResults) {
			if (item.needsAttention) {
				needsAttention = true
			}
			switch (item.status) {
				case 'approved':
					approvedAssetIds.push(item.assetId)
					break
				case 'placeholder':
					placeholderAssetIds.push(item.assetId)
					break
				case 'aborted':
					abortedAssetIds.push(item.assetId)
					break
				case 'unsupported':
					unsupportedAssetIds.push(item.assetId)
					break
				case 'needs_attention':
					needsAttention = true
					break
			}
		}

		return {
			results,
			orderedResults,
			approvedAssetIds,
			placeholderAssetIds,
			abortedAssetIds,
			unsupportedAssetIds,
			needsAttention,
			peakConcurrency: tracker.peakConcurrency,
			startedOrder: tracker.startedOrder,
			completedOrder,
		}
	}
}
