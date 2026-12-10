import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { createProviderLimiter, type ProviderLimiter } from './agent/index'
import {
	listWorkflowsCommand,
	readItemCommand,
	readWorkflowCommand,
} from './agent/workflows'
import {
	getBible,
	openBibleProject,
	readSourceParagraphs,
} from './bible/editing'
import { confirmBibleBatch } from './bible/editing/patch'
import { patchBibleEntry } from './bible/editing/patch-entry'
import { keepStaleAsset } from './bible/staleness'
import { contentCopy } from './cache-copy'
import { sweepCacheDir } from './cache-sweep'
import { EventReplay } from './chat/events'
import { registerChat } from './chat/register'
import {
	type ConfigCipher,
	type ConfigStore,
	createConfigStore,
} from './config'
import type { CommandInput, CreatorFrame, EventEnvelope } from './contract'
import { validatedEvent } from './contract/events'
import { validatedStyleLibraryEvent } from './contract/style-library'
import {
	publishBibleChanged,
	publishChapterChanged,
} from './events/work-events'
import { isFsError } from './fs-error'
import { catalogBilling } from './models/catalog/billing'
import { parseBinding } from './project/binding'
import type { ProductionStage } from './project/production'
import { slotOf as referenceSlotOf } from './project/visual-workbench/references'
import { createRegistry, type Registry } from './registry'
import type { ReplayOptions } from './replay'
import { registerModelCommands } from './runtime-models'
import { registerStyleLibraryCommands } from './style-library/commands'
import { existing } from './synthesis/patch'
import {
	assetUsage,
	clearUsageRecordedListener,
	listUsage,
	setUsageRecordedListener,
	workSpend,
} from './usage'
import { projectSpend, type RunBudget } from './usage/spend'

export type CreatorRuntimeOptions = {
	/** Creator data directory (config store, project bindings, cache). */
	dataDir: string
	/** Creator generation stamped on every published frame. */
	generation: number
	/**
	 * Receives every event frame the runtime publishes. Events published
	 * before a sink attaches are dropped, matching the utility-process
	 * transport where frames only flow once the port connects.
	 */
	onEvent?: (frame: CreatorFrame) => void
	/** Receives production busy/idle transitions. */
	onActive?: (active: boolean) => void
	/**
	 * Cipher sealing config secrets. Required — there is no default key
	 * anywhere in this package: the desktop utility process receives a random
	 * data key from the main process, the dev bridge and tests inject their
	 * own explicit keys.
	 */
	cipher: ConfigCipher
	/**
	 * Whether the OS keychain protects the data key. Surfaced through the
	 * config snapshot as `secretStorage.protected`; false means secrets are
	 * only obfuscated (Linux without a secret service).
	 */
	keychainAvailable: boolean
	/**
	 * Explicit per-run spending limits. Production (the desktop app) leaves
	 * this unset; evaluation harnesses and tests pass it explicitly.
	 */
	runBudget?: RunBudget
	/**
	 * Optional stage filter for evaluation runs. Production leaves this unset
	 * (all stages run); when provided, excluded stages (such as visual
	 * preparation when `art` is omitted) do not trigger model calls.
	 */
	stages?: readonly ProductionStage[]
	/**
	 * Moves paths into the operating system's trash. Only the desktop host
	 * (Electron `shell.trashItem`) provides one; runtimes without it
	 * report the removal's trash step as unavailable instead of deleting
	 * anything for good.
	 */
	trashItems?: (paths: string[]) => Promise<void>
	/**
	 * Optional shared provider concurrency limiter across interactive chat
	 * (including sub-agents) and background production. Defaults to a single
	 * runtime-scoped limiter so both entry points share global and per-provider
	 * concurrency caps.
	 */
	limiter?: ProviderLimiter
}

export type CreatorRuntime = {
	registry: Registry
	config: ConfigStore
	dataDir: string
	cacheDir: string
	/** True once shutdown has started; no new sessions open afterwards. */
	closing(): boolean
	/**
	 * Attaches the event sink after construction (the transport connects).
	 * Pass undefined to detach; frames published while detached are dropped.
	 */
	attachEventSink(sink: ((frame: CreatorFrame) => void) | undefined): void
	/** Drains production, chats and editor sessions (idempotent). */
	shutdown(): Promise<void>
}

/**
 * In-process creator runtime: the same command registry the desktop utility
 * process serves over its message port, without the transport. `entry.ts`
 * wires this factory to `process.parentPort`; the evaluation harness drives
 * the registry directly. This module is a mechanical extraction of what used
 * to be entry.ts module scope — behavior is unchanged.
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
	let production: ReturnType<typeof loadProduction> | undefined
	const editorWorks = new Map<string, ReturnType<typeof openEditorWork>>()

	// Power-save accounting has two independent sources of long model work:
	// production/preparation (signalled through loadProduction's busy chain)
	// and interactive chat/agent workflow runs (signalled per chat session).
	// The host receives their union — a lid close must not suspend the
	// machine while either is burning paid model calls.
	let productionBusy = false
	const chatBusyWorks = new Map<string, number>()
	let activePublished = false
	function updateActive() {
		const active = productionBusy || chatBusyWorks.size > 0
		if (active === activePublished) return
		activePublished = active
		options.onActive?.(active)
	}
	const onActive = (active: boolean) => {
		if (productionBusy === active) return
		productionBusy = active
		updateActive()
	}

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

	/**
	 * PRD-7：作品设置落盘后刷新在跑的制作会话（作品设置抽屉、
	 * config.update/reset、Agent 提案共用）。刷新是后台动作，不进
	 * 写回路径的往返——自动保存泵每次字段改动都在写，await 全量
	 * 模型重解析会把配置存储读取的延迟叠进每一次保存 IPC；会话侧的
	 * 重读由 settings: 资源锁与写回串行，制作输入在每个步骤开始就
	 * 重读 work.json，一致性不依赖刷新完成的时序。失败记日志而不
	 * 回滚：设置已落盘，会话在下一个动作还会再刷新。
	 */
	function refreshProductionSettings() {
		void production
			?.then((service) => service.refreshSettings())
			.catch((error) => {
				console.error('novelive: unable to refresh production settings', error)
			})
	}

	async function openEditorWork(workId: string) {
		// Session opens wait for the startup sweep: an asset copied into the
		// cache below must never be one the sweep is about to delete, and one
		// the sweep already deleted must be re-copied here rather than served
		// as a broken reference.
		await sweepDone
		const [{ Project }, { ProjectEditor }] = await Promise.all([
			import('./project'),
			import('./editor/history'),
		])
		let directory: string
		try {
			// 绑定文件的第二行是作品名（project/binding.ts 的格式注释）：
			// 只有第一行是工程目录，整文件内容直接当路径会把标题折进路径里。
			directory = parseBinding(
				await readFile(join(dataDir, 'projects', workId), 'utf8'),
			).directory
		} catch (error) {
			if (!isFsError(error, 'ENOENT')) throw error
			throw { code: 'not_found', message: '工程中找不到这部作品' }
		}
		const project = await Project.open(directory)
		try {
			const series = await project.read(projectFiles.series)
			for (const volumeId of series.volumeIds) {
				const volume = await project.read(projectFiles.volume(volumeId))
				if (!volume.workIds.includes(workId)) continue
				const work = await project.read(projectFiles.work(volumeId, workId))
				if (
					!project.database
						.prepare('SELECT 1 FROM work WHERE work_id = ?')
						.get(workId)
				)
					project.tasks.registerWork({ workId, title: work.title })
				return {
					project,
					volumeId,
					editor: new ProjectEditor(
						project,
						volumeId,
						workId,
						(chapterId, revision, reason) =>
							publishChapterChanged(publish, {
								workId,
								chapterId,
								revision,
								reason,
							}),
					),
				}
			}
			throw { code: 'not_found', message: '工程中找不到这部作品' }
		} catch (error) {
			project.close()
			throw error
		}
	}

	async function revisionsFor(workId: string) {
		const session = await editorWork(workId)
		const { CreativeRevisions } = await import('./editor/revisions')
		return new CreativeRevisions(
			session.project,
			workId,
			session.editor,
			{
				rewriteScene: async (...args) =>
					(await productionSession(workId)).rewriteScene(...args),
				redraw: async (...args) =>
					(await productionSession(workId)).redraw(...args),
				adoptImage: async (...args) =>
					(await productionSession(workId)).adoptImage(...args),
				redo: async (...args) =>
					(await productionSession(workId)).redo(...args),
				imageConcurrency: async () =>
					(await productionSession(workId)).imageConcurrency(),
			},
			{
				progress: (update) =>
					publish({
						scope: 'work',
						scopeId: workId,
						seq: 0,
						at: new Date().toISOString(),
						event: {
							type: 'action.progress',
							payload: { workId, ...update },
						},
					}),
				assetReplaced: () =>
					publishBibleChanged(publish, {
						workId,
						volumeId: session.volumeId,
						reason: 'asset',
					}),
			},
		)
	}

	registry.register('editor.resolveMark', async (input) => {
		const { editor } = await editorWork(input.workId)
		return editor.resolveMark(input)
	})
	registry.register('editor.rewriteScene', async (input, signal) =>
		(await revisionsFor(input.workId)).rewriteScene(input, signal),
	)
	registry.register('editor.applyRewrite', async (input) =>
		(await revisionsFor(input.workId)).applyRewrite(input),
	)
	registry.register('editor.selectImage', async (input) =>
		(await revisionsFor(input.workId)).selectImage(input),
	)
	registry.register('editor.imageRevision', async (input) => ({
		revision: await (await revisionsFor(input.workId)).imageRevision(
			input.assetId,
		),
	}))
	registry.register('editor.regenerateImage', async (input, signal) => {
		const result = await (await revisionsFor(input.workId)).regenerateImage(
			input,
			signal,
		)
		if (result.status !== 'candidates') return result
		const { project } = await editorWork(input.workId)
		return {
			...result,
			candidates: await Promise.all(
				result.candidates.map(async (candidate) => {
					const bytes = await project.readFile(candidate.cachePath)
					const cachePath = `editor/${createHash('sha256').update(bytes).digest('hex')}${extname(candidate.cachePath)}`
					const destination = join(cacheDir, cachePath)
					await mkdir(dirname(destination), { recursive: true })
					await writeFile(destination, bytes)
					return { ...candidate, cachePath }
				}),
			),
		}
	})

	registry.register('editor.pendingResults', async (input) => {
		const { results } = await (await revisionsFor(input.workId)).pendingResults(
			input,
		)
		// Candidate cache paths inside the project tree are not resource URLs:
		// copy each into the content-addressed cache exactly like a fresh
		// regeneration does, so the picker can display re-attached candidates.
		const { project } = await editorWork(input.workId)
		return {
			results: await Promise.all(
				results.map(async (result) => {
					if (result.kind !== 'candidates') return result
					return {
						...result,
						candidates: await Promise.all(
							result.candidates.map(async (candidate) => {
								const bytes = await project.readFile(candidate.cachePath)
								const cachePath = `editor/${createHash('sha256').update(bytes).digest('hex')}${extname(candidate.cachePath)}`
								const destination = join(cacheDir, cachePath)
								await mkdir(dirname(destination), { recursive: true })
								await writeFile(destination, bytes)
								return { ...candidate, cachePath }
							}),
						),
					}
				}),
			),
		}
	})
	registry.register('editor.discardPending', async (input) =>
		(await revisionsFor(input.workId)).discardPending(input),
	)
	function editorWork(workId: string) {
		let session = editorWorks.get(workId)
		if (!session) {
			session = openEditorWork(workId).catch((error) => {
				editorWorks.delete(workId)
				throw error
			})
			editorWorks.set(workId, session)
		}
		return session
	}

	registry.register('editor.open', async (input) => {
		const { project, editor } = await editorWork(input.workId)
		const result = await editor.open(input)
		try {
			const entries = await Promise.all(
				result.registry.entries.map(async (entry) => {
					const unavailable = () => ({
						...entry,
						path: `editor/unavailable/${createHash('sha256').update(`${project.root}/${entry.id}`).digest('hex')}${extname(entry.path)}`,
					})
					if (entry.status === 'pending') return unavailable()
					let bytes: Buffer
					try {
						bytes = await project.readFile(entry.path)
					} catch (error) {
						if (isFsError(error, 'ENOENT')) return unavailable()
						throw error
					}
					const path = `editor/${createHash('sha256').update(bytes).digest('hex')}${extname(entry.path)}`
					const destination = join(cacheDir, path)
					await mkdir(dirname(destination), { recursive: true })
					await writeFile(destination, bytes)
					return { ...entry, path }
				}),
			)
			return { ...result, registry: { ...result.registry, entries } }
		} catch (error) {
			await editor.close({ ...input, editorId: result.editorId })
			throw error
		}
	})
	registry.register('editor.close', async (input) =>
		(await editorWork(input.workId)).editor.close(input),
	)
	registry.register('editor.editLine', async (input) =>
		(await editorWork(input.workId)).editor.editLine(input),
	)
	registry.register('editor.editLines', async (input) =>
		(await editorWork(input.workId)).editor.editLines(input),
	)
	registry.register('editor.undo', async (input) =>
		(await editorWork(input.workId)).editor.undo(input),
	)
	registry.register('editor.snapshot', async (input) =>
		(await editorWork(input.workId)).editor.snapshotDetails(input),
	)
	registry.register('editor.history', async (input) => {
		const { project } = await editorWork(input.workId)
		const { listHistory } = await import('./editor/history')
		return listHistory(project, input)
	})
	registry.register('editor.resolveHistoryAsset', async (input) => {
		const { project } = await editorWork(input.workId)
		// 读取面收口在两类 webp：历史归档（history/assets/…，before 缩略图）
		// 与注册表在册的生产素材（assets/…，after 缩略图——换图条目的新图
		// 记录的就是注册表路径）。`..`/反斜杠在词法层被拒，
		// project.readFile 另有 realpath 围堵，符号链接逃逸无路。
		if (!/^(?:history\/)?assets\/[a-z0-9][a-z0-9/_-]*\.webp$/.test(input.path))
			return null
		let bytes: Buffer
		try {
			bytes = await project.readFile(input.path)
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return null
			throw error
		}
		const cachePath = `editor/history/${createHash('sha256').update(bytes).digest('hex')}.webp`
		const destination = join(cacheDir, cachePath)
		await mkdir(dirname(destination), { recursive: true })
		await writeFile(destination, bytes)
		return { cachePath }
	})
	registry.register('editor.saveRules', async (input) => {
		const { project, volumeId } = await editorWork(input.workId)
		const { saveRules } = await import('./editor/rules')
		return saveRules(project, volumeId, input)
	})
	registry.register('work.getSettings', async (input) => {
		const { project, volumeId } = await editorWork(input.workId)
		const { readSettings } = await import('./editor/rules/settings')
		return readSettings(project, volumeId, input)
	})
	registry.register('work.saveSettings', async (input) => {
		const { project, volumeId } = await editorWork(input.workId)
		const { saveSettings } = await import('./editor/rules/settings')
		const saved = await saveSettings(project, volumeId, input)
		// 与 config.update 相同：让在跑的制作会话换上新设置，还没开始的
		// 任务按新设置执行（PRD-7，后台刷新，见 refreshProductionSettings）。
		refreshProductionSettings()
		return saved
	})
	registry.register('work.restoreDerivedAccent', async (input) => {
		const { project, volumeId } = await editorWork(input.workId)
		const { restoreDerivedAccent } = await import('./editor/rules/settings')
		const saved = await restoreDerivedAccent(project, volumeId, input)
		refreshProductionSettings()
		return saved
	})
	const chats = new Map<string, ReturnType<typeof openChat>>()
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
		// 画风库两个事件不进 contract/events.ts 的 validators（common.md 禁止
		// 编辑该文件）：发布侧校验在这里按 kind 分派，校验强度与其余事件相同。
		if (
			envelope.event.type === 'styleLibrary.changed' ||
			envelope.event.type === 'styleLibrary.progress'
		)
			validatedStyleLibraryEvent(envelope.event)
		else validatedEvent(envelope.event)
		envelope.seq = ++eventSeq
		events.append(envelope)
		sendEvent?.({ type: 'event', generation, envelope })
	}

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
	async function openChat(workId: string) {
		await sweepDone
		const project = await openBibleProject(dataDir, workId)
		try {
			const { projectChat } = await import('./chat/project')
			const chatReplay: ReplayOptions = {
				...chatReplayOptions(),
				spend: (request, send) => {
					const active = runBudget
					if (!active) return send(request, { tokens: 0, images: 0 })
					return projectSpend(project.database, active)(request, send)
				},
			}
			const chat = await projectChat(
				project,
				workId,
				config,
				cacheDir,
				chatReplay,
				(event) => {
					const envelope: EventEnvelope = {
						scope: 'work',
						scopeId: workId,
						seq: 0,
						at: new Date().toISOString(),
						event,
					}
					publish(envelope)
				},
				await revisionsFor(workId),
				{
					limiter,
					emitJob: (event) => {
						const envelope: EventEnvelope = {
							scope: 'work',
							scopeId: workId,
							seq: 0,
							at: new Date().toISOString(),
							event,
						}
						publish(envelope)
					},
					onActiveRunsChange: (count) => {
						if (count > 0) chatBusyWorks.set(workId, count)
						else chatBusyWorks.delete(workId)
						updateActive()
					},
					watchVolumeResynthesis: async (...args) =>
						(await getProduction()).watchVolumeResynthesis(
							project,
							workId,
							...args,
						),
					// Agent 提案落盘作品设置后刷新在跑的制作会话（PRD-7），
					// 与作品设置抽屉／config.update 走同一条后台刷新通道。
					settingsChanged: refreshProductionSettings,
				},
				async (...args) =>
					(await getProduction()).resynthesizeVolume(project, workId, ...args),
				{
					chapter: (chapterId, reason) =>
						publishChapterChanged(publish, { workId, chapterId, reason }),
					bible: (reason, volumeId) =>
						publishBibleChanged(publish, {
							workId,
							reason,
							...(volumeId !== undefined ? { volumeId } : {}),
						}),
				},
			)
			return { chat, project }
		} catch (error) {
			project.close()
			throw error
		}
	}

	async function getChat(workId: string) {
		if (closing) throw { code: 'cancelled', message: '创作端正在关闭' }
		let opening = chats.get(workId)
		if (!opening) {
			opening = openChat(workId)
			chats.set(workId, opening)
			opening.catch((error) => {
				// Eviction must survive rejection; the open error itself propagates
				// to every `getChat` caller awaiting the same promise.
				console.error('Chat session failed to open', error)
				chats.delete(workId)
			})
		}
		return (await opening).chat
	}

	/**
	 * CON-2：作品被释放（从书库移除、重新定位、卷合并丢弃）后，
	 * 挂在该 workId 上的会话必须关掉——否则聊天／编辑器继续读写一个
	 * 绑定已经不存在的工程，之后以裸 `not_found` 失败。
	 * 播放器没有持久会话，但在途的资源加载由 production 服务按 workId
	 * 记账：evictWorkSessions 经 production.release 把它们作废并等 settle，
	 * 释放返回时再没有读者握着工程文件夹。
	 */
	async function releaseWorkSessions(workId: string) {
		const chatOpening = chats.get(workId)
		if (chatOpening) {
			chats.delete(workId)
			try {
				const { chat, project } = await chatOpening
				await chat.close()
				const { drainResourceLocks } = await import('./editor/history')
				await drainResourceLocks(project)
				project.close()
			} catch (error) {
				// 打开本身就失败的会话没有资源可泄：关闭失败不盖掉释放动作。
				console.error('novelive: unable to close released chat session', error)
			}
		}
		const editorSession = editorWorks.get(workId)
		if (editorSession) {
			editorWorks.delete(workId)
			try {
				const { project } = await editorSession
				const { drainResourceLocks } = await import('./editor/history')
				await drainResourceLocks(project)
				project.close()
			} catch (error) {
				console.error(
					'novelive: unable to close released editor session',
					error,
				)
			}
		}
	}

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

	function loadProduction() {
		const directory = process.env.NL_PRODUCTION_CASSETTE_DIR
		// Production sessions copy assets into the cache on demand; like the
		// editor and chat paths they must not race the startup sweep.
		return Promise.all([import('./project/production'), sweepDone]).then(
			([{ createProduction }]) =>
				createProduction(
					dataDir,
					config,
					{
						...strictReplayOptions(),
						// Kernel-era write/review requests embed generated NVS line
						// ids (random per compile), so production replay identities must
						// normalize them no matter which env var supplies the cassette
						// directory; the kernel cassettes are recorded normalized too.
						normalizeIds: true,
						...(directory ? { directory, reuseRecorded: true } : {}),
					},
					publish,
					(active) => onActive(active),
					() => runBudget,
					options.stages,
					limiter,
					chatReplayOptions(),
					{
						chapterChanged: (chapterWorkId, chapterId, reason) =>
							// The production chapter commit does not carry the new content
							// revision; consumers reload instead of trusting a stale hash.
							publishChapterChanged(publish, {
								workId: chapterWorkId,
								chapterId,
								reason,
							}),
						bibleChanged: (bibleWorkId, volumeId, reason) =>
							publishBibleChanged(publish, {
								workId: bibleWorkId,
								reason,
								...(volumeId !== undefined ? { volumeId } : {}),
							}),
					},
				),
		)
	}

	const limiter: ProviderLimiter = options.limiter ?? createProviderLimiter()
	function chatReplayOptions(): ReplayOptions | undefined {
		const directory = process.env.NL_CHAT_CASSETTE_DIR
		return directory
			? { directory, normalizeIds: true, reuseRecorded: true }
			: strictReplayOptions()
	}

	// Evaluation harnesses pass `options.runBudget` at construction; e2e tests
	// install or update it via `debug.setRunBudget`. Production itself never
	// sets a budget and reads no budget environment variables.
	let runBudget: RunBudget | undefined = options.runBudget
	function getProduction() {
		if (closing) throw { code: 'cancelled', message: '创作端正在关闭' }
		production ??= loadProduction()
		return production
	}

	async function productionSession(workId: string) {
		return (await getProduction()).get(workId)
	}

	registry.register('config.get', () => config.get())
	registry.register('config.preflight', () => config.preflight())
	registry.register('library.list', async () =>
		(await import('./project/library')).listLibrary(dataDir),
	)
	/**
	 * 移除／重新定位共用：先释放制作会话（调度器、工程句柄）再走
	 * releaseWorkSessions 的聊天／编辑器关闭。会话状态持久在 project.db
	 * 里，重开会话无损恢复。
	 */
	async function evictWorkSessions(workId: string) {
		if (production) await (await production).release(workId)
		await releaseWorkSessions(workId)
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
	registry.register('library.relocate', async ({ workId, directory }) => {
		const { relocateLibraryBinding } = await import('./project/library')
		// 校验先行：目标文件夹确实装着这部作品才动内存里的会话与绑定。
		const relocated = await relocateLibraryBinding(dataDir, workId, directory)
		await evictWorkSessions(workId)
		if (production) await (await production).restoreBinding(workId)
		publishLibraryChanged(workId)
		return relocated
	})
	registry.register('library.remove', async ({ workId, trash }) => {
		// 先读出绑定目标（回收站要用），再把内存里这部作品的一切会话
		// 关掉——制作（调度器、工程句柄）、Agent 聊天与编辑器——否则
		// 回收站挪走的文件夹还被人握着，打开的编辑器继续对着不存在的
		// 文件报错（CON-2 同类）。
		const bound = await existing(() =>
			readFile(join(dataDir, 'projects', workId), 'utf8'),
		)
		const bindingTarget =
			bound === undefined ? undefined : parseBinding(bound).directory
		if (!bindingTarget)
			throw { code: 'not_found', message: '书库里没有这部作品' }
		await evictWorkSessions(workId)
		const { removeLibraryBinding } = await import('./project/library')
		await removeLibraryBinding(dataDir, workId)
		// 绑定已忘：无论回收站步骤成败，书库成员已经变了。
		publishLibraryChanged(workId)
		let trashed = false
		let trashError: string | undefined
		if (trash) {
			if (!options.trashItems) {
				trashError = '当前环境没有系统回收站'
			} else {
				try {
					await options.trashItems([bindingTarget])
					trashed = true
				} catch (error) {
					trashError = error instanceof Error ? error.message : String(error)
				}
			}
		}
		return {
			removed: true as const,
			trashed,
			...(trashError ? { trashError } : {}),
		}
	})
	registry.register('usage.list', (input) => listUsage(dataDir, input))
	registry.register('usage.workSpend', ({ workId }) =>
		workSpend(dataDir, workId),
	)
	registry.register('usage.assetRefs', async (input) => {
		const { project } = await editorWork(input.workId)
		return assetUsage(project, input)
	})
	registry.register('bible.get', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		const result = await getBible(project, input)
		// 准备状态适配器（BI-1）：目前取自生产服务的存活准备对象与已开
		// 会话快照；task 01 的持久化准备状态机落地后只需改这一段接线。
		const productionService = production ? await production : undefined
		const preparation = productionService
			? await productionService.peekPreparation(input.workId)
			: undefined
		// 参考图显示投影（与编辑器条目的缓存复制同一语义，任务 08）：
		// references[].path 的工程内路径是持久真相，但 novelive://cache 只
		// 服务 userData 缓存目录——出网前逐张复制成内容寻址的缓存副本，
		// 界面 resourceUrl() 直用。文件缺失（作品包不含原图等）保留原路径
		// 透出。回写安全：references 不进 bible.patch 可编辑字段，Agent
		// 提议的条目负载由创作端从自己的设定集读取构造，永不回吃 wire
		// 上的投影路径。
		const projectReferences = async <
			T extends { references?: { path: string; description: string }[] },
		>(
			entries: T[],
		): Promise<T[]> =>
			Promise.all(
				entries.map(async (entry) => {
					if (!entry.references?.length) return entry
					return {
						...entry,
						references: await Promise.all(
							entry.references.map(async (reference) => {
								// 结构化槽位是 wire 投影层的派生（description 前缀规则
								// 与 visual-workbench/references 的 slotOf 同源）——UI 的
								// 槽位判定不匹配中文前缀；不落库。
								const slot = referenceSlotOf(reference.description)
								const withSlot = slot ? { ...reference, slot } : reference
								const cachePath = await contentCopy(
									referenceCopyMemo,
									cacheDir,
									join(project.root, reference.path),
									reference.path,
									extname(reference.path),
									() => project.readFile(reference.path),
								)
								if (cachePath === undefined) return withSlot
								return { ...withSlot, path: cachePath }
							}),
						),
					}
				}),
			)
		return {
			...result,
			characters: await projectReferences(result.characters),
			locations: await projectReferences(result.locations),
			styles: await projectReferences(result.styles),
			// 运行中带上 detail（准备进度）；失败/停止也如实上报——
			// 否则准备失败后设定集页只剩光秃秃的「暂无条目」，创作者
			// 无从得知是去制作页重试还是继续等。
			...(preparation !== undefined ? { preparation } : {}),
		}
	})
	registry.register('bible.sourceParagraphs', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		return await readSourceParagraphs(project, input)
	})
	registry.register('bible.patch', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		const result = await patchBibleEntry(project, input)
		publishBibleChanged(publish, {
			workId: input.workId,
			volumeId: input.volumeId,
			reason: 'patch',
		})
		return result
	})
	registry.register('bible.confirmBatch', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		const result = await confirmBibleBatch(project, input)
		// 零确认即零写入（全部跳过或没有命中）：不写盘就不发事件，
		// 避免打开中的设定集页为一次无变化的批量确认重读一遍。
		if (result.confirmedCount > 0)
			publishBibleChanged(publish, {
				workId: input.workId,
				volumeId: input.volumeId,
				reason: 'confirm',
			})
		return result
	})
	registry.register('production.keepStaleAsset', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		const result = await keepStaleAsset(project, input)
		publishBibleChanged(publish, {
			workId: input.workId,
			reason: 'keep',
		})
		return result
	})
	registry.register('agentTrace.workflows', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		// `await` matters: `using` disposes the project when the handler
		// returns, so the projection must settle inside the handler scope.
		return await listWorkflowsCommand(project, input)
	})
	registry.register('agentTrace.workflow', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		return await readWorkflowCommand(project, cacheDir, input)
	})
	registry.register('agentTrace.item', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		return await readItemCommand(project, cacheDir, input)
	})
	registerChat(registry, getChat)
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
	registry.register('config.update', async (patch) => {
		const value = await config.update(patch)
		const affectsProduction =
			'models' in patch ||
			'providers' in patch ||
			'assignments' in patch ||
			'production' in patch ||
			'projectDir' in patch
		if (affectsProduction) refreshProductionSettings()
		publishConfigChanged()
		return value
	})
	registry.register('config.reset', async () => {
		const value = await config.reset()
		await (await production)?.refreshSettings()
		publishConfigChanged()
		return value
	})
	registry.register(
		'production.playerChapter',
		async ({ directory, workId, chapterId }, signal) =>
			(await getProduction()).player(workId, directory, chapterId, signal),
	)
	registry.register('production.playerStatus', async ({ directory, workId }) =>
		(await getProduction()).playerStatus(workId, directory),
	)
	registry.register('production.get', async ({ workId }) => {
		const snapshot = await (await productionSession(workId)).snapshot()
		// 每次读取都向事件流重发同一份快照：快照按活的库状态现算，事件消费者
		// （章末等待的播放器、通知中继）绝不应该拿着比一次读取更旧的真相——
		// 会话内的 emit 只覆盖会话自己写入的变迁，而 project.db 是 WAL 共享
		// 状态（恢复、整包导入、跨连接的种子写入都经过它），读取是系统唯一
		// 必然重新观察全量状态的时机。重发幂等：消费者按内容行动，重复快照
		// 不改变任何状态；消费者也不得在收到此事件时回调 production.get
		// （读取→事件→读取的风暴），契约见 docs/architecture.md 事件一节。
		publish({
			scope: 'work',
			scopeId: workId,
			seq: 0,
			at: new Date().toISOString(),
			event: { type: 'production.snapshot', payload: snapshot },
		})
		return snapshot
	})
	registry.register('production.resolveAsset', async ({ workId, assetId }) =>
		(await productionSession(workId)).asset(assetId),
	)
	registry.register('production.finalizeCard', async (input) =>
		(await productionSession(input.workId)).finalizeCard(input),
	)
	registry.register('production.reopenCard', async (input) =>
		(await productionSession(input.workId)).reopenCard(input),
	)
	registry.register('production.redrawCandidates', async (input) =>
		(await productionSession(input.workId)).redrawCandidates(input),
	)
	registry.register('production.restoreVersion', async (input) =>
		(await productionSession(input.workId)).restoreVersion(input),
	)
	registry.register('production.drawStyleSamples', async (input) =>
		(await productionSession(input.workId)).drawStyleSamples(input),
	)
	registry.register('production.listCharacterCrops', async (input) =>
		(await productionSession(input.workId)).listCharacterCrops(input),
	)
	registry.register('production.setCharacterReference', async (input) =>
		(await productionSession(input.workId)).setCharacterReference(input),
	)
	registry.register('production.removeCharacterReference', async (input) =>
		(await productionSession(input.workId)).removeCharacterReference(input),
	)
	registry.register('production.uploadCharacterReference', async (input) =>
		(await productionSession(input.workId)).uploadCharacterReference(input),
	)
	registry.register('production.start', async ({ workId }) =>
		(await productionSession(workId)).start(),
	)
	registry.register('production.continue', async ({ workId }) =>
		(await productionSession(workId)).continue(),
	)
	registry.register('production.getQueue', async () =>
		(await getProduction()).getQueue(),
	)
	registry.register('production.moveQueueWork', async ({ workId, direction }) =>
		(await getProduction()).moveQueueWork(workId, direction),
	)
	registry.register('production.stop', async (input) =>
		(await productionSession(input.workId)).stop(input),
	)
	registry.register(
		'production.prioritizeChapter',
		async ({ workId, chapterId }) => {
			const session = await productionSession(workId)
			session.queue.prioritizeChapter(workId, chapterId)
			return session.snapshot()
		},
	)
	registry.register(
		'production.unprioritizeChapter',
		async ({ workId, chapterId }) => {
			const session = await productionSession(workId)
			session.queue.unprioritizeChapter(workId, chapterId)
			return session.snapshot()
		},
	)
	registry.register('production.redoChapter', async ({ workId, chapterId }) =>
		(await productionSession(workId)).redo(chapterId),
	)
	registry.register('production.retryChapter', async ({ workId, chapterId }) =>
		(await productionSession(workId)).retry(chapterId),
	)
	registry.register(
		'production.pickAssetCandidate',
		async ({ workId, assetId, candidateId }) =>
			(await productionSession(workId)).pickAssetCandidate(
				assetId,
				candidateId,
			),
	)
	registerModelCommands(registry, { config, cacheDir, strictReplayOptions })
	registry.register('config.migrateLegacyProviders', () =>
		config.migrateLegacyProviders(),
	)
	registerStyleLibraryCommands(registry, {
		dataDir,
		config,
		publish,
		trashItems: options.trashItems,
		strictReplayOptions,
	})

	async function importSource(
		payload: CommandInput<'import.file'>,
		signal: AbortSignal,
	) {
		const [{ importFileProject }, { Project }] = await Promise.all([
			import('./import/wizard'),
			import('./project'),
		])
		const staged: string[] = []
		async function register(workIds: string[], projectDir: string) {
			const service = await getProduction()
			using project = await Project.open(projectDir)
			const series = await project.read(projectFiles.series)
			for (const workId of workIds) {
				staged.push(workId)
				// 绑定里同时记住作品名（第二行）：书库的 unreadable 行靠它
				// 显示可读标题而不是裸 UUID。找不到作品的卷布局变化是导入
				// 内部状态，真丢了也不挡注册——标题退化为不写。
				let title: string | undefined
				for (const id of series.volumeIds) {
					const volume = await project.read(projectFiles.volume(id))
					if (!volume.workIds.includes(workId)) continue
					title = (await project.read(projectFiles.work(id, workId))).title
					break
				}
				await service.remember(workId, projectDir, title)
				// 绑定落盘即书库成员变化：共享书库 store 依赖 library.changed
				// 防抖重读，新导入的作品即时出现在书库。
				publishLibraryChanged(workId)
			}
		}
		// IMP-3：导入的四个真实阶段以 import.progress 事件发给渲染端；
		// scopeId 用目标目录——新建工程时尚无目录可言，退回源文件路径，
		// 与界面上正在等待的那一次调用一一对应。
		const progressKey = payload.join?.projectDir ?? payload.folder
		const progress = (stage: 'read' | 'parse' | 'build' | 'copy') => {
			publish({
				scope: 'app',
				scopeId: progressKey,
				seq: 0,
				at: new Date().toISOString(),
				event: {
					type: 'import.progress',
					payload: { projectDir: progressKey, stage },
				},
			})
		}
		try {
			return await importFileProject({ ...payload, signal, progress }, register)
		} catch (error) {
			const settled = await Promise.allSettled(
				staged.map(async (id) => {
					await rm(join(dataDir, 'projects', id), { force: true })
					// CON-2：回滚撤掉的绑定同样释放会话（导入窗口期打开过该作品的边角）。
					await releaseWorkSessions(id)
				}),
			)
			// The import error propagates either way; a rollback failure on top of
			// it escalates into an AggregateError so neither failure is lost
			// (same shape as the save-data migration rollback).
			const rollbackErrors = settled.flatMap((result, index) =>
				result.status === 'rejected'
					? [
							new Error(
								`Import rollback failed for staged project ${staged[index]}`,
								{ cause: result.reason },
							),
						]
					: [],
			)
			if (rollbackErrors.length)
				throw new AggregateError(
					[error, ...rollbackErrors],
					'Import rollback failed',
				)
			throw error
		}
	}
	registry.register('import.file', (payload, signal) =>
		importSource(payload, signal),
	)
	registry.register('import.target', async ({ projectDir }) => {
		const { readImportTarget } = await import('./import/wizard/join')
		return readImportTarget(projectDir)
	})
	// IMP-1：恢复核对向导——从工程目录重建 wizard 视图。
	registry.register('import.resume', async ({ projectDir }) => {
		const { resumeImportWizard } = await import('./import/wizard')
		return resumeImportWizard(projectDir)
	})
	registry.register('import.readParagraphs', async ({ projectDir, ranges }) => {
		const { readImportParagraphs } = await import('./import/wizard')
		return readImportParagraphs(projectDir, ranges)
	})
	registry.register('import.discard', async ({ projectDir }) => {
		const { discardImportDraft } = await import('./import/wizard')
		const service = await getProduction()
		return discardImportDraft(projectDir, async (dropped) => {
			for (const workId of dropped) {
				await evictWorkSessions(workId)
				await service.forget(workId)
				publishLibraryChanged(workId)
			}
		})
	})
	// IMP-7：加入系列前的只读结构预览。
	registry.register('import.previewJoin', async (payload, signal) => {
		const { previewJoinStructure } = await import('./import/wizard')
		return previewJoinStructure({ ...payload, signal })
	})
	registry.register(
		'import.revise',
		async (
			{ projectDir, layout, selectedIllustrations, visualIdea },
			signal,
		) => {
			const [{ reviseTxtProject }, { Project }] = await Promise.all([
				import('./import/wizard'),
				import('./project'),
			])
			const service = await getProduction()
			const released: string[] = []
			const result = await reviseTxtProject(
				projectDir,
				layout,
				selectedIllustrations,
				async (dropped) => {
					// CON-2：卷合并丢弃的作品在文件交换之前就完成释放——制作
					// 调度、在途播放器加载与聊天／编辑器会话全部关掉、在途
					// 加载 settle，重写窗口里再没有读者握着卷文件。绑定此时
					// 还不能删：revise 失败/取消会把文件原样搬回，rolled-back
					// 工程里这些作品还在，删掉绑定就把它们从书库弄丢了；
					// 遗忘推迟到 revise 成功之后（下面）。
					released.push(...dropped)
					for (const workId of dropped) await evictWorkSessions(workId)
				},
				signal,
				visualIdea,
			)
			if (result.status === 'error') return result
			// revise 成功落地：被丢弃的作品连文件一起消失了，现在遗忘绑定。
			for (const workId of released) {
				await service.forget(workId)
				publishLibraryChanged(workId)
			}
			using merged = await Project.open(result.projectDir)
			const mergedSeries = await merged.read(projectFiles.series)
			for (const workId of result.workIds) {
				let title: string | undefined
				for (const volumeId of mergedSeries.volumeIds) {
					const volume = await merged.read(projectFiles.volume(volumeId))
					if (!volume.workIds.includes(workId)) continue
					title = (await merged.read(projectFiles.work(volumeId, workId))).title
					break
				}
				await service.remember(workId, result.projectDir, title)
				publishLibraryChanged(workId)
			}
			return result
		},
	)

	registry.register('events.list', async ({ scope, scopeId, afterSeq }) => {
		const service =
			scope === 'work' && production ? await production : undefined
		return {
			...events.list(
				scopeId,
				afterSeq,
				scope,
				service?.records(scopeId) ?? [],
				service?.hasRecords(scopeId) ?? false,
			),
			snapshot: scope === 'app' ? { ready: true, generation } : null,
		}
	})
	if (process.env.NL_E2E === '1') {
		registry.register('debug.sqliteSmoke', async () => {
			const { DatabaseSync } = await import('node:sqlite')
			const directory = await mkdtemp(join(tmpdir(), 'novelive-sqlite-'))
			try {
				using db = new DatabaseSync(join(directory, 'smoke.sqlite'))
				const journalMode = db
					.prepare('PRAGMA journal_mode = WAL')
					.get()?.journal_mode
				assert.equal(journalMode, 'wal')
				db.exec('CREATE TABLE smoke (value INTEGER NOT NULL)')
				db.prepare('INSERT INTO smoke (value) VALUES (?)').run(1)
				const value = db.prepare('SELECT value FROM smoke').get()?.value
				assert.equal(value, 1)
				return { ok: true, journalMode, value } as const
			} finally {
				await rm(directory, { recursive: true, force: true })
			}
		})
		registry.register('debug.sharpSmoke', async () => {
			const { default: sharp } = await import('sharp')
			const png = await sharp({
				create: { width: 2, height: 2, channels: 3, background: '#ffffff' },
			})
				.png()
				.toBuffer()
			const decoded = await sharp(png).raw().toBuffer()
			return {
				ok: decoded.length === 12 && decoded.every((byte) => byte === 255),
			}
		})
		registry.register('debug.setRunBudget', async (input) => {
			// The IPC payload carries no billing declarations, so the budget
			// resolves them from the catalog entries — the same declarations
			// eval passes explicitly (spec §2: never a model-id branch in
			// usage/spend itself).
			runBudget = input.budget
				? { ...input.budget, modelBilling: catalogBilling }
				: undefined
			return { ok: true }
		})
	}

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
		await Promise.allSettled([
			production?.then((session) => session.close()),
			...[...chats.values()].map(async (opening) => {
				const { chat, project } = await opening
				await chat.close()
				const { drainResourceLocks } = await import('./editor/history')
				await drainResourceLocks(project)
				project.close()
			}),
		])
		await Promise.allSettled(
			[...editorWorks.values()].map(async (session) => {
				const { project } = await session
				const { drainResourceLocks } = await import('./editor/history')
				await drainResourceLocks(project)
				project.close()
			}),
		)
		editorWorks.clear()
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
