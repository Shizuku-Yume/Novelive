/** Host runtime assembly: wires process-level services, transport event publishing, host capability handler modules, and embeds the crew app assembly (`../runtime.ts`). */
import assert from 'node:assert/strict'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { sweepCacheDir } from '../../cache-sweep'
import { createConfigStore } from '../../config'
import {
	type CreatorFrame,
	type EventEnvelope,
	validatedEvent,
} from '../../contract'
import { DomainProject } from '../../domain/project'
import { sampleWorkId } from '../../domain/usage'
import {
	EventReplay,
	publishBibleChanged,
	publishChapterChanged,
} from '../../events'
import { existing } from '../../fs-error'
import {
	createPlayerLoadTracker,
	installationsDirectory,
	parseBinding,
	readInstallations,
	resolveRegistry,
	writeBinding,
} from '../../project'
import { createRegistry } from '../../registry'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import { createStyleLibraryStore, selectWorkStyle } from '../../style-library'
import {
	clearUsageRecordedListener,
	setUsageRecordedListener,
} from '../../usage'
import { createCrewAppRuntime } from '../runtime'
import {
	createCrewModelResolver,
	createCrewStyleReader,
	createCrewToolContextFactory,
} from './crew-bridge'
import { createEditorSessionManager } from './editor'
import { registerHostHandlers } from './modules'
import { createPictureRenderer } from './picture'
import type {
	CreatorRuntime,
	CreatorRuntimeOptions,
	HostHandlerContext,
} from './types'
import { sampleProject } from './writer-sample'

/**
 * In-process creator host runtime: the same command registry the desktop
 * utility process serves over its message port, without the transport.
 * `entry.ts` wires this factory to `process.parentPort`; tests and evaluation
 * harnesses drive the registry directly.
 */
export function createCreatorRuntime(
	options: CreatorRuntimeOptions,
): CreatorRuntime {
	const generation = options.generation
	const registry = createRegistry()
	const dataDir = options.dataDir
	assert(dataDir, 'Creator data directory is required')
	const config = createConfigStore(
		dataDir,
		options.cipher,
		options.keychainAvailable,
	)
	const cacheDir = join(dataDir, 'cache')
	// 参考图/候选投影的内容寻址复制记忆（任务 08 修复轮）：bible.patch
	// 触发的 bible.changed 会让界面每次按键重读一遍 bible.get，逐张重读
	// 重哈希参考图是数十 MB 的 IO。键语义与工作台候选投影共用同一助手
	// （cache-copy.ts）；键带 mtime+size，同路径重写自动失效，随运行时
	// 寿命生灭。
	const referenceCopyMemo = new Map<string, string>()
	let sendEvent: ((frame: CreatorFrame) => void) | undefined = options.onEvent
	const playerLoads = createPlayerLoadTracker()
	const assetResolveMemo = new Map<string, string>()

	function strictReplayOptions(): ReplayOptions | undefined {
		if (process.env.NL_REPLAY !== 'strict') return undefined
		const delay = Number(process.env.NL_REPLAY_DELAY_MS)
		const fault = process.env.NL_REPLAY_FAULT
		return {
			delayMs: Number.isSafeInteger(delay) && delay > 0 ? delay : undefined,
			fault:
				fault === 'disconnect' || fault === 'bad-image' ? fault : undefined,
		}
	}

	async function readBindingDir(workId: string) {
		const content = await existing(() =>
			readFile(join(dataDir, 'projects', workId), 'utf8'),
		)
		return content === undefined ? undefined : parseBinding(content).directory
	}

	async function rememberBinding(
		workId: string,
		directory: string,
		title?: string,
	) {
		await writeBinding(dataDir, workId, directory, title)
	}

	async function forgetBinding(workId: string) {
		await rm(join(dataDir, 'projects', workId), { force: true })
	}

	const events = new EventReplay()
	// Sequences belong to this creator generation. Reopened sessions republish their
	// persisted chapter records with new seqs; clients must reset afterSeq when the
	// creator generation changes.
	let eventSeq = 0
	let closing = false

	// Sender-side event validation: every envelope the runtime publishes must
	// carry a schema-valid payload for its kind. An invalid event is a creator
	// bug and throws here at the publish boundary, visible to the command or
	// task that produced it, instead of reaching clients unchecked.
	function publish(envelope: EventEnvelope) {
		validatedEvent(envelope.event)
		envelope.seq = ++eventSeq
		events.append(envelope)
		sendEvent?.({ type: 'event', generation, envelope })
	}

	// 配置落盘后广播 config.changed：挂载中的预检横幅（导入向导、制作页）
	// 按事件重读 config.preflight，不会停留在配置修复之前的旧结论上；
	// 事件不携带配置本身，与 library.changed 同一「重读一次」合同。
	function publishConfigChanged() {
		publish({
			scope: 'app',
			scopeId: 'config',
			seq: 0,
			at: new Date().toISOString(),
			event: { type: 'config.changed', payload: {} },
		})
	}

	/**
	 * 书库成员变化（PLY-1/SHR-2 的跨路由实时性）：library.relocate/remove 与
	 * 导入注册路径在绑定落盘后广播 library.changed——共享书库 store
	 * （packages/ui/src/shell/library-store.ts）按这个事件防抖重读，
	 * 播放器路由在 AppShell 之外、拿不到 store 的 refresh() 也能保持新鲜。
	 */
	function publishLibraryChanged(workId: string) {
		publish({
			scope: 'app',
			scopeId: 'library',
			seq: 0,
			at: new Date().toISOString(),
			event: { type: 'library.changed', payload: { workId } },
		})
	}

	// Power-save accounting has two independent sources of long model work:
	// production/preparation (signalled through loadProduction's busy chain)
	// and interactive chat/agent workflow runs (signalled per chat session).
	// The host receives their union — a lid close must not suspend the
	// machine while either is burning paid model calls.
	const chatBusyWorks = new Map<string, number>()
	let activePublished = false
	function updateActive() {
		const active = chatBusyWorks.size > 0
		if (active === activePublished) return
		activePublished = active
		options.onActive?.(active)
	}

	const replayFetch = process.env.NL_REPLAY
		? createReplayFetch({
				...strictReplayOptions(),
				normalizeIds: process.env.NL_REPLAY_REBIND_IDS === '1',
			})
		: undefined

	const styleStore = createStyleLibraryStore(join(dataDir, 'styles'))
	const crewApp = createCrewAppRuntime({
		loadWorkStyle: (project, scope, styleId) =>
			selectWorkStyle(project, styleStore, scope, styleId, {
				preserveExisting: true,
			}),
		async onWorkRenamed(workId, directory, title) {
			await rememberBinding(workId, directory, title)
			publishLibraryChanged(workId)
		},
		async saveWorkflowPreset(name, steps) {
			await config.saveWorkflowPreset(name, steps)
			publishConfigChanged()
		},
		cacheDir,
		listBoundWorkIds: async () => {
			const files = await existing(() =>
				readdir(join(dataDir, 'projects'), { withFileTypes: true }),
			)
			return (files ?? [])
				.filter(
					(f) =>
						f.isFile() && !f.name.startsWith('.') && !f.name.endsWith('.tmp'),
				)
				.map((f) => f.name)
				.sort()
		},
		resolveProjectDir: async (workId) => {
			const dir = await readBindingDir(workId)
			return dir || (workId === sampleWorkId ? sampleProject(dataDir) : null)
		},
		openInstalled: async (workId, version) => {
			const work = (await readInstallations(dataDir)).find(
				(entry) => entry.workId === workId && entry.version === version,
			)
			return (
				work && {
					project: await DomainProject.open(
						join(installationsDirectory(dataDir), work.installation),
					),
					dataDir,
				}
			)
		},
		publishEvent: (envelope) => publish(envelope),
		readCrewConfig: async () => {
			const current = await config.get()
			if ('configError' in current) {
				return { models: {} }
			}
			return current
		},
		writerCatalog: config,
		readWriterConfig: () => config.resolveWriterDefaults(),
		resolveModel: createCrewModelResolver(config),
		drawPicture: createPictureRenderer(config, strictReplayOptions),
		...(replayFetch ? { fetch: replayFetch } : {}),
		toolContextFactory: createCrewToolContextFactory({
			listStyles: createCrewStyleReader(styleStore, cacheDir),
			config,
			onPreferenceChange(workId, revision, planRevision, changedFields) {
				publish({
					scope: 'work',
					scopeId: workId,
					seq: 0,
					at: new Date().toISOString(),
					event: {
						type: 'crew.settingsChanged',
						payload: {
							workId,
							revision,
							planRevision,
							roles: changedFields.includes('writer')
								? ['writer']
								: changedFields.includes('workflow')
									? ['producer']
									: [],
							changedFields,
						},
					},
				})
			},
			strictReplayOptions,
		}),
		onActiveChange: (workId, active) => {
			if (active) chatBusyWorks.set(workId, 1)
			else chatBusyWorks.delete(workId)
			updateActive()
		},
		onSettingsSaved: () => {},
	})

	// The cache is keyed by content hash and never shrinks on its own: sweep
	// it once at creator start, before any session opens. Session-opening
	// entry points (editor works, chat sessions, production) await `sweepDone`
	// so no open session can reference a file the sweep removes. `chat/` is
	// excluded wholesale: chat attachments are user-owned single copies
	// referenced from project.db, not re-derivable cache. A sweep failure or
	// overrun never blocks startup — the budget elapses or the error is
	// logged and the cache degrades to unbounded until the next start.
	const sweepBudgetMs = Number(process.env.NL_CACHE_SWEEP_BUDGET_MS) || 10_000
	const budget = Promise.withResolvers<void>()
	const budgetTimer = setTimeout(() => {
		console.error('Cache sweep exceeded its startup budget')
		budget.resolve()
	}, sweepBudgetMs)
	budgetTimer.unref()
	const sweepDone = Promise.race([
		sweepCacheDir(cacheDir, undefined, undefined, ['chat/']).then(
			({ removedBytes, removed }) => {
				if (removed)
					console.info(
						`Cache sweep removed ${removed} entries (${removedBytes} bytes)`,
					)
			},
			(error: unknown) => console.error('Cache sweep failed', error),
		),
		budget.promise,
	]).finally(() => clearTimeout(budgetTimer))

	const emitBibleChanged: HostHandlerContext['publishBibleChanged'] = (
		payload,
	) => publishBibleChanged(publish, payload)

	const emitChapterChanged: HostHandlerContext['publishChapterChanged'] = (
		payload,
	) => publishChapterChanged(publish, payload)

	const editorSessions = createEditorSessionManager({
		config,
		crewApp,
		sweepDone,
		readBindingDir,
		publish,
		publishBibleChanged: emitBibleChanged,
		publishChapterChanged: emitChapterChanged,
	})

	/**
	 * 移除／重新定位共用：先释放制作会话（调度器、工程句柄）再走
	 * releaseWorkSessions 的聊天／编辑器关闭。会话状态持久在 project.db
	 * 里，重开会话无损恢复。
	 */
	async function evictWorkSessions(workId: string) {
		await playerLoads.settle(workId)
		await editorSessions.releaseWorkSessions(workId)
		await crewApp.evictWork(workId)
	}

	const hostCtx: HostHandlerContext = {
		dataDir,
		cacheDir,
		generation,
		config,
		crewApp,
		events,
		playerLoads,
		editorSessions,
		referenceCopyMemo,
		assetResolveMemo,
		trashItems: options.trashItems,
		publish,
		publishConfigChanged,
		publishLibraryChanged,
		publishBibleChanged: emitBibleChanged,
		publishChapterChanged: emitChapterChanged,
		strictReplayOptions,
		readBindingDir,
		rememberBinding,
		forgetBinding,
		evictWorkSessions,
		releaseWorkSessions: (workId) => editorSessions.releaseWorkSessions(workId),
		resolveProjectRegistry: resolveRegistry,
	}

	crewApp.register(registry)
	registerHostHandlers(registry, hostCtx)

	// usage.recorded is app-scoped and debounced: recording rows are the
	// source of truth and arrive in bursts during production, so the runtime
	// coalesces each work's burst into one event carrying the newest row
	// timestamp after a short quiet window. Consumers refetch — the event
	// itself carries no rows.
	const usageFlushMs = 2_000
	const usagePending = new Map<string, { at: number; timer: NodeJS.Timeout }>()
	function flushUsage(workId: string) {
		const pending = usagePending.get(workId)
		if (!pending) return
		clearTimeout(pending.timer)
		usagePending.delete(workId)
		publish({
			scope: 'app',
			scopeId: 'app',
			seq: 0,
			at: new Date().toISOString(),
			event: {
				type: 'usage.recorded',
				payload: { workId, at: pending.at },
			},
		})
	}
	// The subscription fans out process-wide (recording happens deep in the
	// pipeline with no runtime handle): every live runtime receives every
	// row and decides for itself whether to publish — this one no-ops once
	// closing, and shutdown detaches exactly its own listener, so
	// overlapping runtimes can never strip each other's subscription.
	const usageListener = ({ workId, at }: { workId: string; at: number }) => {
		if (closing) return
		const pending = usagePending.get(workId)
		if (pending) {
			pending.at = Math.max(pending.at, at)
			clearTimeout(pending.timer)
			pending.timer = setTimeout(() => flushUsage(workId), usageFlushMs)
		} else {
			usagePending.set(workId, {
				at,
				timer: setTimeout(() => flushUsage(workId), usageFlushMs),
			})
		}
	}
	setUsageRecordedListener(usageListener)

	let draining: Promise<void> | undefined

	async function shutdownRuntime() {
		sendEvent = undefined
		closing = true
		// Detach before draining so in-flight model calls recording during
		// shutdown can never publish into a closing transport; pending
		// debounce timers die with their work's burst unreported — the rows
		// themselves are already durable in project.db.
		clearUsageRecordedListener(usageListener)
		for (const pending of usagePending.values()) clearTimeout(pending.timer)
		usagePending.clear()
		await editorSessions.shutdown()
		await crewApp.shutdown()
	}

	return {
		registry,
		config,
		dataDir,
		cacheDir,
		closing: () => closing,
		attachEventSink(sink) {
			sendEvent = sink
		},
		shutdown() {
			draining ??= shutdownRuntime()
			return draining
		},
	}
}
