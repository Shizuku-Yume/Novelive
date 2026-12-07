import { join } from 'node:path'
import type { ProviderLimiter } from '../../agent/index.js'
import type { createConfigStore } from '../../config'
import type { EventEnvelope } from '../../contract'
import { playerUnboundMessage } from '../../contract/errors'
import type { ReplayOptions } from '../../replay'
import type { QueueMove } from '../../scheduler/work-queue'
import { WorkQueue } from '../../scheduler/work-queue'
import {
	noteReplayedImage,
	projectSpend,
	type RunBudget,
} from '../../usage/spend'
import type { Project } from '../index'
import { loadPlayerChapter, loadPlayerStatus } from '../player'
import { forget, readBinding, remember } from './bindings'
import { fail } from './fail'
import { checkOpen, publishBusy, runJob } from './lifecycle'
import { settlePlayerLoads, trackPlayerLoad } from './player-loads'
import { ready, restoreBinding } from './recovery'
import { resynthesizeVolume, watchVolumeResynthesis } from './resynthesis'
import { get } from './session'
import type { ProductionHost, ProductionStage } from './types'

export type { ProductionStage } from './types'

/**
 * Production service assembly: builds the host owner object (all shared
 * mutable state plus service-wide dependencies), wires the cross-domain
 * operations and returns the public command surface. Domain logic lives in
 * the sibling modules — bindings, visual, resynthesis, recovery, preparation,
 * session — each a function of the host.
 */
export function createProduction(
	dataDir: string,
	config: ReturnType<typeof createConfigStore>,
	replay: ReplayOptions | undefined,
	publish: (event: EventEnvelope) => void,
	active: (busy: boolean) => void,
	budget?: RunBudget | (() => RunBudget | undefined),
	stages?: readonly ProductionStage[],
	limiter?: ProviderLimiter,
	resynthesisReplay?: ReplayOptions,
	notify?: ProductionHost['notify'],
) {
	// A getter form lets test harnesses install or replace the budget after
	// startup (the e2e harness sets it over IPC once the app is ready);
	// production callers themselves always pass a plain object or nothing.
	const host: ProductionHost = {
		dataDir,
		cacheDir: join(dataDir, 'cache'),
		bindingsDir: join(dataDir, 'projects'),
		config,
		replay,
		resynthesisReplay,
		limiter,
		budget,
		stages,
		publish,
		notify,
		active,
		sessions: new Map(),
		playerLoads: new Map(),
		settingsRefreshers: new Set(),
		schedulers: new Set(),
		jobs: new Set(),
		shutdown: new AbortController(),
		chapterRecords: new Map(),
		recoveredProjects: new Map(),
		resyntheses: new Map(),
		preparations: new Map(),
		preparationLaunches: new Map(),
		visualChanges: new Map(),
		loading: 0,
		awaitingVisual: 0,
		seq: 0,
		restored: undefined,
		lastQueue: undefined,
		workQueue: undefined as unknown as WorkQueue,
		currentBudget: () => (typeof budget === 'function' ? budget() : budget),
		productionReplay(project: Project): ReplayOptions {
			const mode = replay?.mode ?? process.env.NL_REPLAY
			return {
				...(mode === 'record' && !replay?.directory
					? {
							directory:
								process.env.NL_CASSETTE_DIR ||
								join(project.root, '.novelive', 'production-cassettes'),
						}
					: {}),
				...replay,
				...(limiter
					? {
							fetch: limiter.wrapFetch(replay?.fetch ?? globalThis.fetch, {
								priority: 'background',
							}),
						}
					: {}),
				reuseRecorded: replay?.reuseRecorded,
				spend: (request, send) => {
					const activeBudget = host.currentBudget()
					if (!activeBudget) return send(request, { tokens: 0, images: 0 })
					return projectSpend(project.database, activeBudget)(request, send)
				},
				onReplay:
					mode === 'strict' && host.currentBudget()
						? (request, response) =>
								noteReplayedImage(
									project.database,
									request,
									response,
									host.currentBudget(),
								)
						: undefined,
			}
		},
		visualChanged(root: string) {
			const change = host.visualChanges.get(root)
			host.visualChanges.delete(root)
			change?.resolve()
		},
		publishBusy() {
			publishBusy(host)
		},
		checkOpen() {
			checkOpen(host)
		},
		runJob<T>(operation: () => Promise<T>): Promise<T> {
			return runJob(host, operation)
		},
		publishQueue(queue) {
			host.publishBusy()
			const key = JSON.stringify(queue)
			if (key === host.lastQueue) return
			host.lastQueue = key
			publish({
				scope: 'app',
				scopeId: 'app',
				seq: ++host.seq,
				at: new Date().toISOString(),
				event: { type: 'production.queue', payload: queue },
			})
		},
		get(workId: string) {
			return get(host, workId)
		},
		ready() {
			return ready(host)
		},
	}
	host.workQueue = new WorkQueue((queue) => host.publishQueue(queue))

	return {
		remember: (workId: string, directory: string, title?: string) =>
			remember(host, workId, directory, title),
		forget: (workId: string) => forget(host, workId),
		get: (workId: string) => get(host, workId),
		// Read-only preparation probe for surfaces outside production (the
		// bible page): reports whether a preparation is in flight for the
		// work's project — without opening a session, which would start
		// preparation as a side effect. A live session's snapshot state
		// refines the result when the session is already open.
		async peekPreparation(
			workId: string,
		): Promise<{ running: boolean; detail?: string } | undefined> {
			const root = await readBinding(host, workId)
			if (!root) return undefined
			const preparation = host.preparations.get(root)
			if (preparation) {
				// A finished preparation object is never evicted from the map —
				// only failures are — so presence alone cannot mean running:
				// the preparation outlives its completion for the session's own
				// reuse, and a done run must report done or the bible banner
				// （正在整理设定） would never clear while the app lives. The
				// sentinel must be a macrotask: a resolved-promise sentinel would
				// always win the race against the one-microtask-later resolution
				// of even an already-settled running promise's then-chain.
				const sentinel = Promise.withResolvers<false>()
				const timer = setTimeout(() => sentinel.resolve(false), 0)
				const done = await Promise.race([
					preparation.running.then(
						() => true,
						() => true,
					),
					sentinel.promise,
				]).finally(() => clearTimeout(timer))
				if (!done) return { running: true }
			}
			const session = host.sessions.get(workId)
			if (!session) return undefined
			// The sessions map stores open-promises; `race` against an
			// already-resolved sentinel so only a settled session contributes
			// (microtask ordering: a settled session's continuation is queued
			// first and wins the race).
			// The sentinel must be a macrotask, exactly like the preparation
			// race above: a resolved-promise sentinel always wins against the
			// one-microtask-later resolution of even an already-settled
			// session's then-chain, so the probe would never read the
			// session's persisted preparation state at all (F1).
			const sentinel = Promise.withResolvers<'opening' | undefined>()
			const timer = setTimeout(() => sentinel.resolve('opening'), 0)
			const settled = await Promise.race([
				session.then(
					(value) => value.snapshot().preparation,
					() => undefined,
				),
				sentinel.promise,
			]).finally(() => clearTimeout(timer))
			if (!settled || settled === 'opening') return undefined
			if (settled.status === 'running') return { running: true }
			return { running: false, detail: settled.error?.message }
		},
		resynthesizeVolume: (
			...args: [
				Project,
				string,
				string,
				AbortSignal,
				string,
				string,
				Parameters<typeof resynthesizeVolume>[7],
			]
		) => resynthesizeVolume(host, ...args),
		watchVolumeResynthesis: (
			...args: [Project, string, string, string, AbortSignal]
		) => watchVolumeResynthesis(host, ...args),
		records(workId: string): readonly EventEnvelope[] {
			return host.chapterRecords.get(workId) ?? []
		},
		hasRecords(workId: string) {
			return host.chapterRecords.has(workId)
		},
		async getQueue() {
			await host.ready()
			return host.workQueue.snapshot()
		},
		async moveQueueWork(workId: string, direction: QueueMove) {
			await host.ready()
			return host.workQueue.move(workId, direction)
		},
		/**
		 * Evicts a work's production session (scheduler aborted, project handle
		 * closed). library.remove / library.relocate use it so a removed, trashed
		 * or re-pointed project is never held open; the binding itself is the
		 * caller's business (remove forgets it, relocate rewrites it first).
		 *
		 * CON-2：在途的播放器加载（player/playerStatus 还没落地）也必须了结，
		 * 不能放回工程文件夹——`library.remove(trash)` 会把目录挪进回收站、
		 * 卷合并会在加载半途中重写卷文件，慢一拍的素材拷贝会对着被改写/
		 * 被挪走的工程继续跑。释放动作等待这些加载 settle：在它们开始之前
		 * 抓到的读者照常完成（材料都是释放前读的），落到释放之后才开始的
		 * 加载则以 typed cancelled 拒绝（UI 的 latest-wins 生成计数早已把它
		 * 丢掉），绝不出现无声写到一半的状态。
		 */
		async release(workId: string) {
			const session = host.sessions.get(workId)
			host.sessions.delete(workId)
			if (session) {
				const [settled] = await Promise.allSettled([session])
				if (settled.status === 'fulfilled') {
					settled.value.queue.dispose()
					settled.value.project.close()
				}
			}
			// Also drops the row restored at startup: a work whose session was
			// never opened this run still sits in the queue (等你确认) otherwise.
			host.workQueue.evict(workId)
			host.chapterRecords.delete(workId)
			// CON-2：在途播放器加载也得在释放返回之前了结（语义见
			// player-loads.ts）——否则回收站挪目录/卷合并重写文件时，
			// 慢一拍的素材拷贝还在对着这个工程读写。
			await settlePlayerLoads(host, workId)
		},
		/** library.relocate: the binding points at a new folder; re-read its
		 * queue row from there (release evicted the old one). */
		restoreBinding: (workId: string) => restoreBinding(host, workId),
		async refreshSettings() {
			host.checkOpen()
			await Promise.all(
				[...host.settingsRefreshers].map((refresh) => host.runJob(refresh)),
			)
		},
		async playerStatus(workId: string, selected?: string) {
			return trackPlayerLoad(host, workId, async () => {
				const linked = await readBinding(host, workId)
				if (linked) await host.ready()
				return loadPlayerStatus(
					linked ?? selected ?? fail('not_found', playerUnboundMessage),
					workId,
				)
			})
		},
		async player(
			workId: string,
			selected?: string,
			chapterId?: string,
			signal?: AbortSignal,
		) {
			return trackPlayerLoad(host, workId, async () => {
				const linked = await readBinding(host, workId)
				if (linked) await host.ready()
				return {
					...(await loadPlayerChapter(
						linked ?? selected ?? fail('not_found', playerUnboundMessage),
						workId,
						host.cacheDir,
						chapterId,
						signal,
					)),
					linked: !!linked,
				}
			})
		},
		async close() {
			host.shutdown.abort()
			host.publishBusy()
			for (const root of host.visualChanges.keys()) host.visualChanged(root)
			host.chapterRecords.clear()
			host.workQueue.close()
			for (const scheduler of host.schedulers) scheduler.dispose()
			for (const preparation of host.preparations.values())
				preparation.controller.abort()
			const sessions = [...host.sessions.entries()]
			const [results] = await Promise.all([
				Promise.allSettled(sessions.map(([, session]) => session)),
				Promise.allSettled([
					...host.jobs,
					...[...host.preparations.values()].map(
						(preparation) => preparation.running,
					),
				]),
			])
			await Promise.all(
				results.map(async (result) => {
					if (result.status !== 'fulfilled') return
					const { queue, project, workId } = result.value
					// 工作台出图任务（重画批次/首批补画）跑在自己的任务句柄上，
					// 不在 host.jobs 里——中止并等完它们再关数据库，否则 close
					// 之后仍有写候选目录/建行的任务在半空（拆卸竞态）。
					await result.value.settleWorkbenchJobs()
					await queue.idle()
					host.workQueue.detach(workId)
					project.close()
				}),
			)
			host.publishBusy()
		},
	}
}
