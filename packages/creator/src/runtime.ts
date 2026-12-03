import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { createProviderLimiter, type ProviderLimiter } from './agent/index'
import { listRunsCommand, readRunCommand } from './agent/trace'
import { getBible, openBibleProject } from './bible/editing'
import { patchBibleEntry } from './bible/editing/patch-entry'
import { keepStaleAsset } from './bible/staleness'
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
import {
	publishBibleChanged,
	publishChapterChanged,
} from './events/work-events'
import { isFsError } from './fs-error'
import { catalogBilling } from './models/catalog/billing'
import type { ProductionStage } from './project/production'
import { createRegistry, type Registry } from './registry'
import type { ReplayOptions } from './replay'
import { registerModelCommands } from './runtime-models'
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
			directory = await readFile(join(dataDir, 'projects', workId), 'utf8')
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
		validatedEvent(envelope.event)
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
		return {
			...result,
			// 运行中带上 detail（准备进度）；失败/停止也如实上报——
			// 否则准备失败后设定集页只剩光秃秃的「暂无条目」，创作者
			// 无从得知是去制作页重试还是继续等。
			...(preparation !== undefined ? { preparation } : {}),
		}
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
	registry.register('production.keepStaleAsset', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		const result = await keepStaleAsset(project, input)
		publishBibleChanged(publish, {
			workId: input.workId,
			reason: 'keep',
		})
		return result
	})
	registry.register('agentTrace.runs', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		return listRunsCommand(project.database, input)
	})
	registry.register('agentTrace.run', async (input) => {
		using project = await openBibleProject(dataDir, input.workId)
		return readRunCommand(project.database, input)
	})
	registerChat(registry, getChat)
	registry.register('config.update', async (patch) => {
		const value = await config.update(patch)
		await (await production)?.refreshSettings()
		return value
	})
	registry.register('config.reset', async () => {
		const value = await config.reset()
		await (await production)?.refreshSettings()
		return value
	})
	registry.register(
		'production.playerChapter',
		async ({ directory, workId, chapterId }) =>
			(await getProduction()).player(workId, directory, chapterId),
	)
	registry.register('production.playerStatus', async ({ directory, workId }) =>
		(await getProduction()).playerStatus(workId, directory),
	)
	registry.register('production.get', async ({ workId }) =>
		(await productionSession(workId)).snapshot(),
	)
	registry.register('production.resolveAsset', async ({ workId, assetId }) =>
		(await productionSession(workId)).asset(assetId),
	)
	registry.register('production.confirmVisual', async (input) =>
		(await productionSession(input.workId)).confirm(input),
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
	registry.register('production.stop', async ({ workId }) =>
		(await productionSession(workId)).stop(),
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
	registry.register('production.regenerateCandidates', async (input) =>
		(await productionSession(input.workId)).regenerateCandidates(input),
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

	async function importSource(payload: CommandInput<'import.file'>) {
		const { importFileProject } = await import('./import/wizard')
		const staged: string[] = []
		async function register(workIds: string[], projectDir: string) {
			const service = await getProduction()
			for (const workId of workIds) {
				staged.push(workId)
				await service.remember(workId, projectDir)
			}
		}
		try {
			return await importFileProject(payload, register)
		} catch (error) {
			const settled = await Promise.allSettled(
				staged.map((id) => rm(join(dataDir, 'projects', id), { force: true })),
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
	registry.register('import.file', (payload) => importSource(payload))
	registry.register('import.target', async ({ projectDir }) => {
		const { readImportTarget } = await import('./import/wizard/join')
		return readImportTarget(projectDir)
	})
	registry.register(
		'import.revise',
		async ({ projectDir, layout, selectedIllustrations }) => {
			const { reviseTxtProject } = await import('./project-pipeline')
			const service = await getProduction()
			const result = await reviseTxtProject(
				projectDir,
				layout,
				selectedIllustrations,
				async (dropped) => {
					for (const workId of dropped) await service.forget(workId)
				},
			)
			if (result.status === 'error') return result
			for (const workId of result.workIds)
				await service.remember(workId, result.projectDir)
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
