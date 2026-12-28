import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
} from '@novelive/format/model'
import { forkWorkIdentity } from '@novelive/format/package'
import {
	PackageCodecError,
	type WorkPackage,
} from '@novelive/format/package/codec'

import { musicCatalogueFile } from '../domain/music'
import { isFsError } from '../fs-error'
import {
	formatBinding,
	isProjectRelativePath,
	openProjectDatabase,
	optionalFile,
	Project,
	scopeLevels,
} from '../project'
import { extractPackageContained } from './extract'
import { indexRelease } from './index-release'

export { exportProject, previewExport } from './manifest'

// 导入的工程永远没有 `assets/style/local/` 原图与 `source/references/` 下的
// 创作者上传参考图（导出侧始终跳过，W6；旧包残留也会在解包时跳过）。
// 旧包或手工组装的包可能在 `style.json`、`characters/<id>.json` 或
// `locations/<id>.json` 里留有指向已跳过文件的引用：在导入工程里永远解析不到，
// 留在条目里会让出图报错（如 characterDesignReference → paint 读到 ENOENT）
// 或重复告警，导入时直接删掉缺失文件的引用条目，已有文件与文字描述照常保留。
async function scrubDanglingBibleReferences(
	project: Project,
	scopes: ProjectScope[],
) {
	const existsCache = new Map<string, Promise<boolean>>()
	const fileExists = (relativePath: string) => {
		if (!isProjectRelativePath(relativePath)) return Promise.resolve(false)
		let pending = existsCache.get(relativePath)
		if (!pending) {
			pending = project
				.statFile(relativePath)
				.then((stats) => stats.isFile())
				.catch((error: unknown) => {
					if (isFsError(error, 'ENOENT', 'ENOTDIR')) return false
					throw error
				})
			existsCache.set(relativePath, pending)
		}
		return pending
	}

	async function scrubDocument<
		T extends { references?: { path: string; description: string }[] },
	>(file: ProjectDocument<{ formatVersion: number; entries: T[] }>) {
		const document = await optionalFile(() => project.read(file))
		if (!document) return
		let changed = false
		const entries: T[] = []
		for (const entry of document.entries) {
			if (!entry.references?.length) {
				entries.push(entry)
				continue
			}
			const kept: NonNullable<T['references']> = []
			for (const reference of entry.references) {
				if (await fileExists(reference.path)) kept.push(reference)
				else changed = true
			}
			if (kept.length === entry.references.length) {
				entries.push(entry)
				continue
			}
			const { references: _, ...rest } = entry
			entries.push((kept.length ? { ...rest, references: kept } : rest) as T)
		}
		if (changed) await project.write(file, { ...document, entries })
	}

	async function scrubDirectory<
		T extends { references?: { path: string; description: string }[] },
	>(
		file: (
			id: string,
		) => ProjectDocument<{ formatVersion: number; entries: T[] }>,
	) {
		const dir = dirname(file('entry').path)
		const names = await optionalFile(() => project.listDirectory(dir))
		if (!names) return
		for (const name of names) {
			if (!/^[a-z0-9][a-z0-9_-]*\.json$/.test(name)) continue
			await scrubDocument(file(name.slice(0, -5)))
		}
	}

	for (const scope of scopes) {
		await scrubDocument(projectFiles.style(scope))
		await scrubDirectory((id) => projectFiles.character(scope, id))
		await scrubDirectory((id) => projectFiles.location(scope, id))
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
		await project.write(projectFiles.series, {
			...archive.series,
			seriesId: randomUUID(),
		})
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
			const chapterIds = await indexRelease(project, volumeId, work, workId)
			const { music, ...editable } = work
			if (music?.length)
				await project.write(musicCatalogueFile(volumeId, workId), { music })
			const copy = {
				...editable,
				sourceWorkId: work.workId,
				chapterIds,
				...forkWorkIdentity(
					{ workId: work.workId, version: work.version },
					workId,
				),
			}
			if ('release' in copy) Reflect.deleteProperty(copy, 'release')
			await project.write(projectFiles.work(volumeId, workId), copy)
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
		await scrubDanglingBibleReferences(project, [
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
		if (options?.signal?.aborted)
			throw new PackageCodecError('cancelled', '已取消')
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
