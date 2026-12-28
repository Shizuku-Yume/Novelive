import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import type { CommandInput, CommandOutput } from '../contract'
import type { CrewRoleDto } from '../contract/refs'
import type { UsageOrigin } from '../contract/usage'
import { aggregateUsage, sampleDirectory, sampleWorkId } from '../domain/usage'
import { isFsError } from '../fs-error'
import {
	installationsDirectory,
	Project,
	parseBinding,
	readInstallations,
} from '../project'
import type { UsagePhase } from './context.js'
import { styleUsage } from './style'

const ROLE_TO_PHASE: Record<string, UsagePhase> = {
	producer: 'chat',
	archivist: 'synthesize',
	writer: 'write',
	reviewer: 'review',
	director: 'stage',
	painter: 'draw',
	art_supervisor: 'preview',
}
type UsageFilter = CommandInput<'usage.list'>

export async function listUsage(
	dataDir: string,
	filter?: UsageFilter,
): Promise<CommandOutput<'usage.list'>> {
	const result: CommandOutput<'usage.list'> = {
		...aggregateUsage([], filter),
		...(filter?.workId ? { workId: filter.workId } : {}),
		records: [],
		staleAssets: [],
		unreadableProjects: [],
	}
	let names: string[]
	try {
		names = await readdir(join(dataDir, 'projects'))
	} catch (error) {
		if (!isFsError(error, 'ENOENT')) throw error
		names = []
	}
	if (!filter?.workId || filter.workId === sampleWorkId) {
		const directory = join(dataDir, sampleDirectory)
		const exists = await readdir(dataDir).then(
			(files) => files.includes(sampleDirectory),
			(error: unknown) => {
				if (isFsError(error, 'ENOENT')) return false
				throw error
			},
		)
		if (exists)
			result.records.push(...(await projectUsage(directory, filter)).records)
	}
	if (!filter?.workId) await styleUsage(dataDir, result.records, filter)
	const directories = new Set<string>()
	// 绑定文件第二行是作品名：只有第一行是工程目录；整文件内容当路径
	// 会把标题折进路径，真实工程全被误报 moved。标题行同时是
	// unreadable 行的人话标签（文件夹读不到时创作者仍能认出这是哪部
	// 作品），随行带出。
	for (const name of names) {
		let binding: { directory: string; title?: string } | undefined
		try {
			binding = parseBinding(
				await readFile(join(dataDir, 'projects', name), 'utf8'),
			)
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
	// 在导入的作品包里进入故事也会用到模型。
	for (const { installation } of await readInstallations(dataDir)) {
		const directory = join(installationsDirectory(dataDir), installation)
		if (directories.has(directory)) continue
		directories.add(directory)
		result.records.push(...(await projectUsage(directory, filter)).records)
	}
	result.records.sort(
		(a, b) => b.usage.at - a.usage.at || a.id.localeCompare(b.id),
	)
	return { ...result, ...aggregateUsage(result.records, filter) }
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
					`SELECT * FROM usage WHERE work_id = ? AND created_at >= ? AND created_at < ?
						${filter?.model ? ' AND model = ?' : ''} ORDER BY created_at, request_key`,
				)
				.all(
					workId,
					filter?.since ?? 0,
					filter?.until ?? Number.MAX_SAFE_INTEGER,
					...(filter?.model ? [filter.model] : []),
				)
			for (const row of rows) {
				const rawConnection =
					typeof row.connection === 'string' && row.connection.length > 0
						? row.connection
						: undefined
				const separatorIndex = rawConnection?.indexOf(' / ') ?? -1
				const providerName =
					rawConnection && separatorIndex > 0
						? rawConnection.slice(0, separatorIndex)
						: undefined
				const common = {
					link,
					at: Number(row.created_at),
					phase: ROLE_TO_PHASE[String(row.role)] ?? 'chat',
					model: String(row.model),
					requestKey: String(row.request_key),
					chapterId: row.chapter_id === null ? null : String(row.chapter_id),
					taskId: row.task_id === null ? null : String(row.task_id),
					sessionId: row.session_id === null ? null : String(row.session_id),
					role: row.role as CrewRoleDto,
					...(providerName !== undefined ? { provider: providerName } : {}),
					...(rawConnection !== undefined ? { connection: rawConnection } : {}),
				}
				result.records.push({
					id: common.requestKey,
					usage: {
						...common,
						kind: row.kind as 'text' | 'image',
						requestCount: 1,
						imageCount: Number(row.image_count),
						inputTokens: Number(row.input_tokens),
						outputTokens: Number(row.output_tokens),
						cacheReadTokens: Number(row.cache_read_tokens),
						cacheWriteTokens: row.cache_write_tokens as number | null,
						origin: row.origin as UsageOrigin | null,
						...(row.settled === 0 ? { unreported: true as const } : {}),
					},
				})
			}
			for (const row of project.database
				.prepare(
					"SELECT asset_id FROM asset WHERE work_id = ? AND status = 'stale' ORDER BY asset_id",
				)
				.all(workId))
				result.staleAssets.push({ workId, assetKey: String(row.asset_id) })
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

export function workSpend(dataDir: string, filter: UsageFilter | string) {
	return listUsage(
		dataDir,
		typeof filter === 'string' ? { workId: filter } : filter,
	)
}
