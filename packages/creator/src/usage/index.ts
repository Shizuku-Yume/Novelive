import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Usage } from '@earendil-works/pi-ai'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import type { CommandInput, CommandOutput } from '../contract'
import type { ProductionUsage } from '../contract/queue'
import { isFsError } from '../fs-error'
import { Project } from '../project'
import {
	textUsageSlots,
	type UsageSlot,
	usageConnections,
	usagePricing,
} from './text-slots.js'

export { estimateTokens } from './reservation.js'
export type {
	ModelPrice,
	TaskBudget,
	TaskBudgetLimits,
	TaskBudgetSnapshot,
} from './task-budget.js'
export {
	createTaskBudget,
	defaultChatTaskBudget,
	TaskBudgetError,
} from './task-budget.js'

type Phase = ProductionUsage['phase']
const context = new AsyncLocalStorage<{
	project: Project
	workId: string
	phase: Phase
}>()

export function withUsage<T>(
	project: Project,
	workId: string,
	phase: Phase,
	action: () => T,
): T {
	if (
		!project.database
			.prepare('SELECT 1 FROM work WHERE work_id = ?')
			.get(workId)
	)
		return action()
	return context.run({ project, workId, phase }, action)
}

export function usagePhase<T>(phase: Phase, action: () => T): T {
	const current = context.getStore()
	return current ? context.run({ ...current, phase }, action) : action()
}

export function usageMethods<T extends object>(
	target: T,
	project: Project,
	workId: string,
	phase: Phase,
): T {
	return new Proxy(target, {
		get(object, key, receiver) {
			const value = Reflect.get(object, key, receiver)
			if (typeof value !== 'function') return value
			return (...args: unknown[]) =>
				withUsage(
					project,
					workId,
					key === 'write' ||
						key === 'review' ||
						key === 'stage' ||
						key === 'draw'
						? key
						: phase,
					() => Reflect.apply(value, object, args),
				)
		},
	})
}

/**
 * Subscribers notified synchronously after every recorded usage row. Each
 * live creator runtime installs its own (app-scoped, debounced downstream
 * into the `usage.recorded` event); recording itself never depends on them
 * — rows are the source of truth, the event is only the live-update signal.
 * `at` is the row's own timestamp so a coalescing publisher can carry the
 * newest one.
 */
type UsageRecordedListener = (row: { workId: string; at: number }) => void

// A set rather than a single slot: recording happens deep in the pipeline
// with no runtime handle, and overlapping runtimes in one process (eval
// harness, unit tests) must each decide for themselves whether to publish —
// a shutting-down runtime detaches only its own subscription and can never
// strip the subscription a still-live runtime relies on.
const usageRecordedListeners = new Set<UsageRecordedListener>()

export function setUsageRecordedListener(listener: UsageRecordedListener) {
	usageRecordedListeners.add(listener)
}

/** Detach exactly this runtime's own listener; every other subscriber fans on. */
export function clearUsageRecordedListener(listener: UsageRecordedListener) {
	usageRecordedListeners.delete(listener)
}
function notifyRecorded(workId: string, at: number) {
	for (const listener of usageRecordedListeners) {
		try {
			listener({ workId, at })
		} catch (error) {
			// The listener is a notification convenience; a failing subscriber
			// must never break the model call that just recorded its usage.
			console.error('usage.recorded listener failed', error)
		}
	}
}

/**
 * Record one text model call. `source` is the pi-ai model object the stream
 * ran on: slot, connection identity and the priced marker are read from the
 * metadata the config/model layers attach to it (see `usage/text-slots`).
 * Cost is the pi-ai usage cost total — catalog-derived or provider-reported
 * — and is only persisted when the model carried a real rate card; the
 * zero-cost fallback marks the row honestly unpriced.
 */
export function recordTextUsage(
	model: string,
	usage: Usage,
	slot?: UsageSlot,
	source?: object,
) {
	const current = context.getStore()
	if (!current) return
	const { project, workId, phase } = current
	const identity = (source && usageConnections.get(source)) ?? null
	const priced = source ? (usagePricing.get(source) ?? false) : false
	const at = Date.now()
	project.database
		.prepare(`INSERT INTO usage
		(usage_id, work_id, at, slot, purpose, model, provider_name, connection, usage_input, usage_output, usage_cache_read, usage_cache_write, cost_usd, cost_priced)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.run(
			randomUUID(),
			workId,
			at,
			slot ?? textUsageSlots.get(source ?? {}) ?? 'main',
			phase,
			model,
			identity?.providerName ?? null,
			identity?.connection ?? null,
			usage.input,
			usage.output,
			usage.cacheRead,
			usage.cacheWrite,
			priced ? usage.cost.total : 0,
			priced ? 1 : 0,
		)
	notifyRecorded(workId, at)
}

/**
 * Record one image generation/edit batch. `costUsd` is the batch's catalog
 * price (pi-ai per-token rates applied to the token usage the endpoint
 * reported) when the model has a real rate card, `null` otherwise — image
 * rows are metered per image, so zero returned images means zero cost
 * either way (and no row is recorded).
 */
export function recordImageUsage(
	model: string,
	imageCount: number,
	options?: { costUsd?: number | null; source?: object },
) {
	const current = context.getStore()
	if (!current || !imageCount) return
	const { project, workId, phase } = current
	const identity =
		(options?.source && usageConnections.get(options.source)) ?? null
	const costUsd = options?.costUsd ?? null
	const at = Date.now()
	project.database
		.prepare(`INSERT INTO usage
		(usage_id, work_id, at, slot, purpose, model, provider_name, connection, image_count, cost_usd, cost_priced)
		VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?, ?, ?)`)
		.run(
			randomUUID(),
			workId,
			at,
			phase,
			model,
			identity?.providerName ?? null,
			identity?.connection ?? null,
			imageCount,
			costUsd ?? 0,
			costUsd === null ? 0 : 1,
		)
	notifyRecorded(workId, at)
}

type UsageFilter = CommandInput<'usage.list'>

export async function listUsage(
	dataDir: string,
	filter?: UsageFilter,
): Promise<CommandOutput<'usage.list'>> {
	const result: CommandOutput<'usage.list'> = {
		records: [],
		staleAssets: [],
		unreadableProjects: [],
	}
	let names: string[]
	try {
		names = await readdir(join(dataDir, 'projects'))
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return result
		throw error
	}
	const directories = new Set<string>()
	// 绑定文件格式与书库一致：一行目录，可选第二行作品名（remember 时
	// 写入）。整文件当目录读会把换行符带进路径，真实工程全被误报
	// moved——标题行同时是 unreadable 行的人话标签（文件夹读不到时
	// 创作者仍能认出这是哪部作品），随行带出。两行解析原地展开而不
	// 从 project/library 借 parseBinding：library 的依赖链经 import
	// wizard 回到 agent kernel，会把 estimateTokens 的引用方绕成循环。
	for (const name of names) {
		let binding: { directory: string; title?: string } | undefined
		try {
			const lines = (
				await readFile(join(dataDir, 'projects', name), 'utf8')
			).split('\n')
			binding = { directory: lines[0], title: lines[1] || undefined }
			if (directories.has(binding.directory)) continue
			const history = await projectUsage(binding.directory, filter)
			directories.add(binding.directory)
			result.records.push(...history.records)
			result.staleAssets.push(...history.staleAssets)
		} catch (error) {
			// Real-boundary conversion with narrowing: filesystem failures
			// become typed, UI-visible `unreadableProjects` entries — 'moved'
			// when the binding's directory no longer resolves (ENOENT),
			// 'unreadable' for any other filesystem error. Non-filesystem
			// failures (corrupt documents, unsupported databases, programming
			// errors) propagate. Domain errors like ProjectError also carry a
			// string `code`, so the fs narrowing keys on the `syscall`/`errno`
			// shape only the operating system produces.
			if (
				!(error instanceof Error) ||
				!('syscall' in error) ||
				!('errno' in error)
			)
				throw error
			result.unreadableProjects.push({
				projectId: name,
				reason: isFsError(error, 'ENOENT') ? 'moved' : 'unreadable',
				...(binding?.title ? { title: binding.title } : {}),
				...(binding?.directory ? { directory: binding.directory } : {}),
			})
		}
	}
	result.records.sort((a, b) => b.usage.at - a.usage.at)
	return result
}

async function projectUsage(directory: string, filter?: UsageFilter) {
	const result: Pick<CommandOutput<'usage.list'>, 'records' | 'staleAssets'> = {
		records: [],
		staleAssets: [],
	}
	using project = await Project.open(directory)
	const series = await project.read(projectFiles.series)
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		for (const workId of volume.workIds) {
			if (filter?.workId && workId !== filter.workId) continue
			const link = { seriesId: series.seriesId, volumeId, workId }
			const rows = project.database
				.prepare(
					`SELECT * FROM usage WHERE work_id = ?${filter?.since !== undefined ? ' AND at >= ?' : ''} ORDER BY at, usage_id`,
				)
				.all(
					...(filter?.since !== undefined ? [workId, filter.since] : [workId]),
				)
			for (const row of rows) {
				const common = {
					link,
					at: Number(row.at),
					phase: row.purpose as Phase,
					model: String(row.model),
					costUsd: row.cost_priced ? Number(row.cost_usd) : null,
					...(row.provider_name !== null && row.provider_name !== undefined
						? { provider: String(row.provider_name) }
						: {}),
					...(row.connection !== null && row.connection !== undefined
						? { connection: String(row.connection) }
						: {}),
				}
				result.records.push({
					id: String(row.usage_id),
					usage:
						row.image_count !== null
							? {
									...common,
									kind: 'image',
									imageCount: Number(row.image_count),
								}
							: {
									...common,
									kind: 'text',
									inputTokens: Number(row.usage_input),
									outputTokens: Number(row.usage_output),
									cacheReadTokens: Number(row.usage_cache_read),
									cacheWriteTokens: Number(row.usage_cache_write),
								},
				})
			}
			for (const row of project.database
				.prepare(
					"SELECT asset_key FROM asset WHERE work_id = ? AND status = 'stale' ORDER BY asset_key",
				)
				.all(workId))
				result.staleAssets.push({ workId, assetKey: String(row.asset_key) })
		}
	}
	return result
}

/**
 * Reference scan of one asset key across the work's published chapters:
 * every scene whose compiled script mentions the asset in a stage direction
 * counts once per chapter it appears in. Powers the cascade warning of the
 * shared regenerate flow — a redrawn base image is re-rendered everywhere
 * it is referenced, so the creator deserves the blast radius up front.
 */
export async function assetUsage(
	project: Project,
	input: { workId: string; assetId: string },
): Promise<CommandOutput<'usage.assetRefs'>> {
	const series = await project.read(projectFiles.series)
	let scanVolume: string | undefined
	for (const candidate of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(candidate))
		if (volume.workIds.includes(input.workId)) {
			scanVolume = candidate
			break
		}
	}
	if (scanVolume === undefined)
		throw { code: 'not_found', message: '工程中找不到这部作品' }
	const volumeId = scanVolume
	const work = await project.read(projectFiles.work(volumeId, input.workId))
	let sceneCount = 0
	let chapterCount = 0
	let firstChapterIndex: number | undefined
	for (const [index, chapterId] of work.chapterIds.entries()) {
		const ref = { volumeId, workId: input.workId, chapterId }
		const chapter = await project
			.read(projectFiles.chapter(ref))
			.catch(() => undefined)
		if (!chapter) continue
		let scenes = 0
		for (const sceneId of chapter.sceneIds) {
			const source = await project
				.readFile(projectFiles.scene(ref, sceneId))
				.then((buffer) => buffer.toString())
				.catch(() => undefined)
			if (source === undefined) continue
			const hit = parseScript(source).scenes.some((scene) =>
				scene.lines.some(
					(line) => line.type === 'action' && line.args.asset === input.assetId,
				),
			)
			if (hit) scenes += 1
		}
		if (!scenes) continue
		sceneCount += scenes
		chapterCount += 1
		if (firstChapterIndex === undefined) firstChapterIndex = index + 1
	}
	return {
		sceneCount,
		chapterCount,
		...(firstChapterIndex !== undefined ? { firstChapterIndex } : {}),
	}
}

/**
 * Per-work spend totals across all time, grouped by production phase — the
 * small projection the production page reads for its live "已用" line. One
 * aggregate query per work instead of the row scan `usage.list` performs;
 * unpriced rows count into the token/image totals but never into cost.
 */
export async function workSpend(
	dataDir: string,
	workId: string,
): Promise<CommandOutput<'usage.workSpend'>> {
	const empty = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		imageCount: 0,
		costUsd: null as number | null,
	}
	const result: CommandOutput<'usage.workSpend'> = {
		workId,
		totals: { ...empty },
		byPhase: [],
	}
	const directory = await findProjectDirectory(dataDir, workId)
	if (!directory) return result
	using project = await Project.open(directory)
	const rows = project.database
		.prepare(
			`SELECT purpose,
				COALESCE(SUM(usage_input), 0) AS input_tokens,
				COALESCE(SUM(usage_output), 0) AS output_tokens,
				COALESCE(SUM(usage_cache_read), 0) AS cache_read,
				COALESCE(SUM(usage_cache_write), 0) AS cache_write,
				COALESCE(SUM(image_count), 0) AS images,
				SUM(CASE WHEN cost_priced = 1 THEN cost_usd ELSE 0 END) AS priced_cost,
				SUM(cost_priced) AS priced_rows
			FROM usage WHERE work_id = ? GROUP BY purpose`,
		)
		.all(workId)
	for (const row of rows) {
		const bucket = {
			phase: String(row.purpose),
			inputTokens: Number(row.input_tokens),
			outputTokens: Number(row.output_tokens),
			cacheReadTokens: Number(row.cache_read),
			cacheWriteTokens: Number(row.cache_write),
			imageCount: Number(row.images),
			costUsd: Number(row.priced_rows) > 0 ? Number(row.priced_cost) : null,
		}
		result.byPhase.push(bucket)
		result.totals.inputTokens += bucket.inputTokens
		result.totals.outputTokens += bucket.outputTokens
		result.totals.cacheReadTokens += bucket.cacheReadTokens
		result.totals.cacheWriteTokens += bucket.cacheWriteTokens
		result.totals.imageCount += bucket.imageCount
		if (bucket.costUsd !== null)
			result.totals.costUsd = (result.totals.costUsd ?? 0) + bucket.costUsd
	}
	result.byPhase.sort((a, b) => a.phase.localeCompare(b.phase))
	return result
}

/**
 * Resolve the project directory a work lives in from its binding. Returns
 * undefined when the binding is missing or unreadable — a work the library
 * cannot open has no readable spend either, and the caller renders zeros.
 */
async function findProjectDirectory(dataDir: string, workId: string) {
	try {
		const target = await readFile(join(dataDir, 'projects', workId), 'utf8')
		return target
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}
