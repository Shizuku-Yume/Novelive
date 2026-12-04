import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
	copyFile,
	mkdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { packageUpdate } from '@novelive/format/package'
import { openPackage, PackageCodecError } from '@novelive/format/package/codec'
import { compileScript } from '@novelive/format/script'
import { toPlaybackBeats } from '../../../player/src/contract/playback'
import type { ShareRequest } from '../contract/share'
import {
	loadPlayerChapter,
	loadPlayerCompilation,
	loadPlayerStatus,
} from '../project/player'
import { optionalFile } from '../project/series/resolve'
import { extractPackageContained } from './extract'
import { initializeExtractedProject } from './project'

type InstalledWork = {
	workId: string
	version: number
	title: string
	installation: string
	chapters: number
	published: number
}

type Updates = Extract<ShareRequest, { operation: 'import' }>['approvedUpdates']
type Migration = Updates[number] & {
	chapters: ReturnType<typeof toPlaybackBeats>[]
}

export class InstalledPackages {
	private readonly directory: string
	private readonly index: string

	private constructor(
		private readonly dataDir: string,
		private readonly archiveDir: string,
		private works: InstalledWork[],
	) {
		this.directory = join(dataDir, 'installed-works')
		this.index = join(this.directory, 'library.json')
	}

	static async open(dataDir: string, documents: string) {
		const saved = await optionalFile(() =>
			readFile(join(dataDir, 'installed-works', 'library.json'), 'utf8'),
		)
		return new InstalledPackages(
			dataDir,
			join(documents, 'Novelive', '导入的作品'),
			saved ? JSON.parse(saved) : [],
		)
	}

	list() {
		return this.works.map(({ installation: _, ...work }) => work)
	}

	private inspect(archive: Awaited<ReturnType<typeof openPackage>>) {
		return archive.works.map(({ work: { workId, version, title } }) => {
			const work = { workId, version }
			const installed = this.works.find((entry) => entry.workId === workId)
			return installed
				? {
						relation: packageUpdate(work, installed) as Exclude<
							ReturnType<typeof packageUpdate>,
							'new'
						>,
						work,
						title,
						installedVersion: installed.version,
					}
				: { relation: 'new' as const, work, title }
		})
	}

	async inspectPath(path: string) {
		using archive = await openPackage(path)
		return this.inspect(archive)
	}

	hasVersion(workId: string, version: number) {
		return this.works.some(
			(work) => work.workId === workId && work.version === version,
		)
	}

	async chapter(workId: string, version: number, chapterId?: string) {
		const work = this.works.find(
			(work) => work.workId === workId && work.version === version,
		)
		if (!work) throw new Error('未找到此版本的作品')
		const root = join(this.directory, work.installation)
		const first =
			chapterId ??
			(await loadPlayerStatus(root, workId)).chapters.find(
				(chapter) => chapter.published,
			)?.chapterId
		return {
			...(await loadPlayerChapter(
				root,
				workId,
				join(this.dataDir, 'cache'),
				first,
			)),
			linked: false,
		}
	}
	/**
	 * 卸载已导入的作品：删除 extracted 安装目录，把归档的 .novelive 挪进
	 * 系统回收站（docs/work-format.md：存档与已读记录保留——它们不在安装
	 * 目录里，而在应用存档数据中）。回收站不可用时归档原地保留，
	 * `archived: false` 让 UI 说清。系列包的多部作品共享一份安装内容：
	 * 最后一部卸载前磁盘上什么都不清理，这种按设计保留用
	 * `keptForSeries` 与「回收站不可用」区分开——前者不需要警告。
	 */
	async uninstall(
		workId: string,
		version: number,
		trash: (path: string) => Promise<void>,
	) {
		const work = this.works.find(
			(work) => work.workId === workId && work.version === version,
		)
		if (!work) throw new Error('未找到此版本的作品')
		// 一次导入的多部作品（系列包）共享同一个安装目录与归档：
		// 最后一部卸载时才清理磁盘，提前删目录会让其余作品无法游玩。
		const next = this.works.filter((entry) => entry !== work)
		const shared = next.some(
			(entry) => entry.installation === work.installation,
		)
		await writeFile(this.index, JSON.stringify(next))
		this.works = next
		if (shared)
			return {
				uninstalled: true as const,
				archived: false,
				keptForSeries: true,
			}
		const root = join(this.directory, work.installation)
		const archive = join(this.archiveDir, `${work.installation}.novelive`)
		await rm(root, { recursive: true, force: true })
		let archived = true
		await trash(archive).catch((error: unknown) => {
			// 与 install 的清理同一约定：系统没有回收站时归档原地保留，
			// 绝不为了卸载干净而永久删除。
			archived = false
			console.warn(`Could not move ${archive} to the trash`, error)
		})
		return { uninstalled: true as const, archived }
	}

	async install(
		packagePath: string,
		approved: Updates,
		withStoppedWrites: (
			migrations: Migration[],
			publish: () => Promise<void>,
		) => Promise<void>,
		trash: (path: string) => Promise<void>,
		options?: {
			/** 解压进度（SHR-2）：真实条目计数；取消经 signal 中止并回滚半成品。 */
			onProgress?: (done: number, total: number) => void
			/** 作品包本体复制的字节进度（复制是大包导入最长的一段）。 */
			onCopy?: (done: number, total: number) => void
			signal?: AbortSignal
		},
	) {
		const installation = randomUUID()
		const archivePath = join(this.archiveDir, `${installation}.novelive`)
		const root = join(this.directory, installation)
		const stagedIndex = join(this.directory, `${installation}.json`)
		let committed = false
		let replaced: Set<string>
		let added: InstalledWork[]
		await mkdir(this.archiveDir, { recursive: true })
		await mkdir(this.directory, { recursive: true })
		try {
			if (options?.signal || options?.onCopy) {
				// copyFile 没有进度也不能取消：大包（数百 MB 素材）必须真实报告
				// 字节进度并响应取消（SHR-2）。
				if (options.signal?.aborted)
					throw new PackageCodecError('cancelled', '已取消')
				const { size } = await stat(packagePath)
				options?.onCopy?.(0, size)
				let done = 0
				const input = createReadStream(packagePath)
				input.on('data', (chunk: string | Buffer) => {
					done +=
						typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
					options?.onCopy?.(done, size)
				})
				try {
					if (options.signal)
						await pipeline(input, createWriteStream(archivePath), {
							signal: options.signal,
						})
					else await pipeline(input, createWriteStream(archivePath))
				} catch (cause) {
					if (options.signal?.aborted)
						throw new PackageCodecError('cancelled', '已取消', { cause })
					throw cause
				}
			} else await copyFile(packagePath, archivePath)
			using archive = await openPackage(archivePath)
			const inspection = this.inspect(archive)
			const updates = inspection.flatMap((entry) =>
				entry.relation === 'update'
					? [
							{
								workId: entry.work.workId,
								installedVersion: entry.installedVersion,
								incomingVersion: entry.work.version,
							},
						]
					: [],
			)
			if (
				updates.length !== approved.length ||
				updates.some(
					(update) =>
						!approved.some(
							(entry) =>
								entry.workId === update.workId &&
								entry.installedVersion === update.installedVersion &&
								entry.incomingVersion === update.incomingVersion,
						),
				)
			)
				throw new PackageCodecError(
					'invalid_selection',
					'The approved versions no longer match',
				)
			const selected = inspection.filter(
				(entry) => entry.relation === 'new' || entry.relation === 'update',
			)
			if (!selected.length) return []
			await extractPackageContained(archive, root, {
				onProgress: options?.onProgress,
				signal: options?.signal,
			})
			initializeExtractedProject(root)
			const migrations: Migration[] = []
			added = []
			for (const entry of selected) {
				const { workId, version } = entry.work
				const { chapters } = await loadPlayerStatus(root, workId)
				const published = chapters.filter((chapter) => chapter.published)
				added.push({
					workId,
					title: entry.title,
					version,
					installation,
					chapters: chapters.length,
					published: published.length,
				})
				const update = updates.find((update) => update.workId === workId)
				if (!update) continue
				const beats = []
				for await (const {
					chapterId,
					chapter,
					registry,
					speakers,
					speakerNames,
					customMarks,
					script,
				} of loadPlayerCompilation(
					root,
					workId,
					published.map((chapter) => chapter.chapterId),
				)) {
					let nextId = 0
					const result = compileScript(script, {
						makeId: (bytes) => (++nextId).toString(16).padStart(bytes * 2, '0'),
						paragraphIds: chapter.paragraphIds,
						sceneIds: chapter.sceneIds,
						assets: registry.entries,
						speakers,
						customMarks: Object.keys(customMarks),
					})
					if (!result.ok)
						throw new PackageCodecError(
							'corrupt_package',
							'Could not compile the incoming chapter',
						)
					beats.push(toPlaybackBeats(chapterId, result.scenes, speakerNames))
				}
				migrations.push({ ...update, chapters: beats })
			}
			const affected = new Set(added.map(({ workId }) => workId))
			const next = [
				...this.works.filter(({ workId }) => !affected.has(workId)),
				...added,
			]
			const retained = new Set(next.map(({ installation }) => installation))
			replaced = new Set(
				this.works
					.map(({ installation }) => installation)
					.filter((id) => !retained.has(id)),
			)
			await writeFile(stagedIndex, JSON.stringify(next), { flag: 'wx' })
			await withStoppedWrites(migrations, async () => {
				await rename(stagedIndex, this.index)
				this.works = next
				committed = true
			})
		} finally {
			if (!committed)
				await Promise.all([
					rm(root, { recursive: true, force: true }),
					rm(archivePath, { force: true }),
					rm(stagedIndex, { force: true }),
				])
		}
		// The update is committed: cleaning up the replaced version must not
		// report the import as failed. Where the system offers no trash (tmpfs,
		// some network or removable drives) the old package stays in place
		// instead of being deleted for good.
		for (const id of replaced) {
			const archive = join(this.archiveDir, `${id}.novelive`)
			await trash(archive).catch((error: unknown) =>
				console.warn(`Could not move ${archive} to the trash`, error),
			)
			await rm(join(this.directory, id), { recursive: true, force: true })
		}
		return added.map(({ workId, version }) => ({ workId, version }))
	}
}
