import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
	type ProjectScope,
	projectFiles,
	type Style,
} from '@novelive/format/model'
import { forkWorkIdentity } from '@novelive/format/package'
import {
	exportPackage,
	PackageCodecError,
	type PackageExportOptions,
	type WorkPackage,
} from '@novelive/format/package/codec'
import { isFsError } from '../fs-error'
import { isProjectRelativePath, Project } from '../project'
import { formatBinding } from '../project/binding'
import { openProjectDatabase } from '../project/database'
import { chapterStates, isChapterPublished } from '../project/publication'
import { optionalFile, scopeLevels } from '../project/series/resolve'
import { extractPackageContained } from './extract'

export async function previewExport({
	projectRoot,
	scope,
}: Omit<PackageExportOptions, 'destination'>) {
	using project = await Project.open(projectRoot)
	const series = await project.read(projectFiles.series)
	const volumes = scope.level === 'series' ? series.volumeIds : [scope.volumeId]
	if (volumes.some((id) => !series.volumeIds.includes(id)))
		throw new PackageCodecError(
			'invalid_selection',
			'Volume is not in the series',
		)
	const warnings: { workId: string; chapterId: string; title: string }[] = []
	let selected = 0
	for (const volumeId of volumes) {
		const volume = await project.read(projectFiles.volume(volumeId))
		for (const workId of volume.workIds) {
			if (scope.level === 'work' && workId !== scope.workId) continue
			selected++
			const rows = project.database
				.prepare(
					'SELECT chapter_id FROM chapter WHERE work_id = ? AND placeholder = 1 ORDER BY ord',
				)
				.all(workId)
			for (const row of rows) {
				const chapterId = String(row.chapter_id)
				const { title } = await project.read(
					projectFiles.chapter({ volumeId, workId, chapterId }),
				)
				warnings.push({ workId, chapterId, title })
			}
		}
	}
	if (!selected)
		throw new PackageCodecError(
			'invalid_selection',
			'Selection contains no works',
		)
	return warnings
}

export async function exportProject(options: PackageExportOptions) {
	using project = await Project.open(options.projectRoot)
	const states = new Map<string, ReturnType<typeof chapterStates>>()
	const released = await exportPackage({
		...options,
		isPublished: ({ workId, chapterId }, hasScenes) => {
			let chapters = states.get(workId)
			if (!chapters) {
				chapters = chapterStates(project, workId)
				states.set(workId, chapters)
			}
			return hasScenes && isChapterPublished(chapters, chapterId, hasScenes)
		},
	})
	for (const { volumeId, work } of released) {
		const file = projectFiles.work(volumeId, work.workId)
		const current = await project.read(file)
		await project.write(file, { ...current, version: work.version })
	}
	return released.map(({ work: { workId, version } }) => ({ workId, version }))
}

// 导入的工程永远没有 `assets/style/local/` 原图（导出侧始终跳过，W6）。
// 手工组装的包可能只带 style.json 引用而不带图片本体，乃至还引用 local/
// 下的路径：这类引用在导入工程里永远解析不到文件，留在 style 条目里只会
// 让每次出图重复告警（validateStyleReferences 逐个丢弃），导入时直接删掉，
// 样本与描述照常保留。
async function scrubDanglingStyleReferences(
	project: Project,
	scopes: ProjectScope[],
) {
	for (const scope of scopes) {
		const file = projectFiles.style(scope)
		const document = await optionalFile(() => project.read(file))
		if (!document) continue
		let changed = false
		const entries = []
		for (const entry of document.entries) {
			if (!entry.references?.length) {
				entries.push(entry)
				continue
			}
			const kept: NonNullable<Style['references']> = []
			for (const reference of entry.references) {
				if (!isProjectRelativePath(reference.path)) {
					changed = true
					continue
				}
				const missing = await project
					.statFile(reference.path)
					.then(() => false)
					.catch((error: unknown) => {
						if (isFsError(error, 'ENOENT', 'ENOTDIR')) return true
						throw error
					})
				if (missing) changed = true
				else kept.push(reference)
			}
			if (kept.length === entry.references.length) {
				entries.push(entry)
				continue
			}
			const { references: _, ...rest } = entry
			entries.push(kept.length ? { ...rest, references: kept } : rest)
		}
		if (changed) await project.write(file, { ...document, entries })
	}
}

export function initializeExtractedProject(root: string) {
	openProjectDatabase(join(root, projectFiles.database), true).close()
}

export async function importProject(
	archive: WorkPackage,
	parent: string,
	dataDir: string,
	options?: {
		/** 解压进度（SHR-2）：真实条目计数，取消经 signal 中止并清理半成品。 */
		onProgress?: (done: number, total: number) => void
		signal?: AbortSignal
	},
) {
	const projectRoot = join(parent, `${archive.series.seriesId}-${randomUUID()}`)
	const registered: string[] = []
	await extractPackageContained(archive, projectRoot, options)
	try {
		initializeExtractedProject(projectRoot)
		using project = await Project.open(projectRoot)
		const ids = new Map(
			archive.works.map(({ work }) => [work.workId, randomUUID()]),
		)
		const renamed = new Map<string, string>()
		const registries = new Map<
			string,
			ReturnType<typeof projectFiles.assetRegistry>
		>()
		for (const { volumeId, work } of archive.works) {
			const workId = ids.get(work.workId)
			if (!workId) throw new Error('包内作品 id 映射缺失')
			const old = projectFiles
				.work(volumeId, work.workId)
				.path.replace(/work\.json$/, '')
			const next = projectFiles
				.work(volumeId, workId)
				.path.replace(/work\.json$/, '')
			await rename(join(projectRoot, old), join(projectRoot, next))
			renamed.set(old, next)
			await project.write(projectFiles.work(volumeId, workId), {
				...work,
				...forkWorkIdentity(
					{ workId: work.workId, version: work.version },
					workId,
				),
			})
			project.tasks.registerWork({ workId, title: work.title })
			project.database
				.prepare("UPDATE work SET status = 'done' WHERE work_id = ?")
				.run(workId)
			for (const [ord, chapterId] of work.chapterIds.entries()) {
				const chapter = await project.read(
					projectFiles.chapter({ volumeId, workId, chapterId }),
				)
				const published = chapter.published ?? chapter.sceneIds.length > 0
				project.database
					.prepare(
						'INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, ?, ?, ?)',
					)
					.run(workId, chapterId, ord, published ? 'published' : 'waiting')
				const taskId = randomUUID()
				project.tasks.enqueue({
					taskId,
					workId,
					kind: 'chapter',
					refId: chapterId,
				})
				project.database
					.prepare(
						"UPDATE task SET status = 'done', phase = 'done' WHERE task_id = ?",
					)
					.run(taskId)
			}
			for (const level of scopeLevels({ level: 'work', volumeId, workId })) {
				const file = projectFiles.assetRegistry(level)
				registries.set(file.path, file)
			}
		}
		for (const file of registries.values()) {
			const registry = await optionalFile(() => project.read(file))
			if (!registry) continue
			for (const asset of registry.entries) {
				for (const [old, next] of renamed) {
					if (asset.path.startsWith(old)) {
						asset.path = next + asset.path.slice(old.length)
						break
					}
				}
			}
			await project.write(file, registry)
		}
		for (const volumeId of archive.series.volumeIds) {
			const file = projectFiles.volume(volumeId)
			const volume = await project.read(file)
			await project.write(file, {
				...volume,
				workIds: volume.workIds.map((id) => {
					const mapped = ids.get(id)
					if (!mapped) throw new Error('卷内作品 id 映射缺失')
					return mapped
				}),
			})
		}
		await scrubDanglingStyleReferences(project, [
			{ level: 'series' },
			...archive.series.volumeIds.map((volumeId) => ({
				level: 'volume' as const,
				volumeId,
			})),
			...archive.works.map(({ volumeId, work }) => ({
				level: 'work' as const,
				volumeId,
				// 作品目录已按新 id 改名，读取要用导入后的 id。
				workId: ids.get(work.workId) ?? work.workId,
			})),
		])
		const bindings = join(dataDir, 'projects')
		await mkdir(bindings, { recursive: true })
		for (const { work } of archive.works) {
			const id = ids.get(work.workId)
			if (!id) throw new Error('包内作品 id 映射缺失')
			const file = join(bindings, id)
			// 与 relocate/remember 同一约定：临时文件 + rename 原子写，
			// 第二行带作品名——工程文件夹被用户挪走（导入为工程的副本
			// 是最常被搬动的），书库 unreadable 行显示作品名而不是裸 UUID；
			// 崩溃也不会留下半截绑定读成错误目录。
			const tmp = join(
				dataDir,
				`.binding-${id}-${Math.random().toString(36).slice(2)}.tmp`,
			)
			await writeFile(tmp, formatBinding(projectRoot, work.title), {
				flag: 'wx',
			})
			await rename(tmp, file)
			registered.push(file)
		}
		return { projectRoot, workIds: [...ids.values()] }
	} catch (error) {
		await Promise.all(registered.map((file) => rm(file, { force: true })))
		await rm(projectRoot, { recursive: true, force: true })
		throw error
	}
}
