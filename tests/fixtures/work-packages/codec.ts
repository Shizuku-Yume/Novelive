// 格式层的手工包夹具：刻意提供完整目录（包括非生产数据和损坏样例）以检测编码、解析和路径约束。
// 实际应用只经 creator 发布清单；此处不读取制作数据库。
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import {
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type Work,
} from '@novelive/format/model'
import {
	includePackageEntry,
	nextExportVersion,
} from '@novelive/format/package'
import { exportPackage as encode } from '@novelive/format/package/codec'
import { isFsError } from '../../../packages/creator/src/fs-error'
import {
	isWorkDocument,
	maxJsonBytes,
	parseJson,
	validateDocument,
} from '../../../packages/format/src/package/codec/documents'
import {
	corrupt,
	PackageCodecError,
} from '../../../packages/format/src/package/codec/error'
import { versionedDocument } from '../../../packages/format/src/package/migrations'

export type PackageWork = { volumeId: string; work: Work }

export type PackageExportOptions = {
	projectRoot: string
	destination: string
	scope: ProjectScope
	includeSource?: boolean
	/**
	 * 进度回调（SHR-1）：枚举开始前收到总条目数，之后每写入一个 zip
	 * 条目收到一次真实计数。取消经 signal 中止在途读写并清理半成品。
	 */
	onProgress?: (done: number, total: number) => void
	signal?: AbortSignal
}

type ExportEntry = { path: string; data?: Buffer }

async function projectFile(root: string, path: string) {
	const parts = path.split('/')
	let absolute = root
	for (const [index, part] of parts.entries()) {
		absolute = join(absolute, part)
		const stat = await lstat(absolute)
		if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())
			throw corrupt(path, 'expected a regular project file')
	}
	return absolute
}

async function readProjectJson(root: string, path: string) {
	const absolute = await projectFile(root, path)
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of createReadStream(absolute)) {
		size += chunk.length
		if (size > maxJsonBytes) throw corrupt(path, 'JSON document too large')
		chunks.push(chunk)
	}
	return versionedDocument(
		path,
		parseJson(path, Buffer.concat(chunks, size)),
		isWorkDocument(path),
	)
}

async function readProjectDocument<T>(root: string, file: ProjectDocument<T>) {
	return validateDocument(
		file.path,
		file.schema,
		await readProjectJson(root, file.path),
	)
}

async function* optionalEntries(
	root: string,
	relative: string,
	includeSource: boolean,
): AsyncGenerator<ExportEntry> {
	let stat: Awaited<ReturnType<typeof lstat>>
	try {
		stat = await lstat(join(root, relative))
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return
		throw error
	}
	if (stat.isDirectory()) {
		const children = await readdir(join(root, relative))
		for (const child of children.sort())
			yield* optionalEntries(root, `${relative}/${child}`, includeSource)
	} else if (stat.isFile() && includePackageEntry(relative, includeSource)) {
		yield { path: relative }
	}
}

async function* sharedEntries(root: string, directory: string) {
	for (const file of ['bible', 'glossary.json', 'styles.css', 'assets'])
		yield* optionalEntries(root, posix.join(directory, file), false)
}

function jsonEntry(path: string, data: object): ExportEntry {
	return { path, data: Buffer.from(`${JSON.stringify(data, null, '\t')}\n`) }
}

async function* selectedEntries(
	{ projectRoot: root, scope, includeSource }: PackageExportOptions,
	works: PackageWork[],
): AsyncGenerator<ExportEntry> {
	const series = await readProjectDocument(root, projectFiles.series)
	const volumeIds =
		scope.level === 'series' ? series.volumeIds : [scope.volumeId]
	if (scope.level !== 'series' && !series.volumeIds.includes(scope.volumeId))
		throw new PackageCodecError(
			'invalid_selection',
			'Volume is not in the series',
		)

	yield jsonEntry(projectFiles.series.path, { ...series, volumeIds })
	yield* sharedEntries(root, '')
	const knownWorkIds = new Set<string>()
	for (const volumeId of volumeIds) {
		const file = projectFiles.volume(volumeId)
		const volume = await readProjectDocument(root, file)
		if (volume.volumeId !== volumeId)
			throw corrupt(file.path, 'volume ID mismatch')
		const workIds = scope.level === 'work' ? [scope.workId] : volume.workIds
		if (scope.level === 'work' && !volume.workIds.includes(scope.workId))
			throw new PackageCodecError(
				'invalid_selection',
				'Work is not in the volume',
			)
		yield jsonEntry(file.path, { ...volume, workIds })
		yield* sharedEntries(root, posix.dirname(file.path))

		for (const workId of workIds) {
			const file = projectFiles.work(volumeId, workId)
			const work = await readProjectDocument(root, file)
			if (work.workId !== workId || knownWorkIds.has(workId))
				throw corrupt(file.path, 'mismatched or duplicate work ID')
			knownWorkIds.add(workId)
			const released = { ...work, version: nextExportVersion(work.version) }
			works.push({ volumeId, work: released })
			yield jsonEntry(file.path, released)
			yield* sharedEntries(root, posix.dirname(file.path))

			for (const chapterId of released.chapterIds) {
				const ref = { volumeId, workId, chapterId }
				const file = projectFiles.chapter(ref)
				const chapter = await readProjectDocument(root, file)
				if (chapter.chapterId !== chapterId)
					throw corrupt(file.path, 'chapter ID mismatch')
				yield jsonEntry(file.path, chapter)
				for (const sceneId of chapter.sceneIds)
					yield { path: projectFiles.scene(ref, sceneId) }
			}
		}
	}
	if (!works.length)
		throw new PackageCodecError(
			'invalid_selection',
			'Selection contains no works',
		)
	if (includeSource) yield* optionalEntries(root, 'source', true)
}

export async function exportPackage(options: PackageExportOptions) {
	const works: PackageWork[] = []
	const entries = []
	try {
		for await (const { path, data } of selectedEntries(options, works)) {
			options.signal?.throwIfAborted()
			entries.push({
				path,
				data:
					data ??
					(await readFile(await projectFile(options.projectRoot, path))),
			})
		}
	} catch (error) {
		if (options.signal?.aborted)
			throw new PackageCodecError('cancelled', '已取消')
		if (error instanceof PackageCodecError) throw error
		throw new PackageCodecError('write_failed', '项目条目不可读', {
			cause: error,
		})
	}
	return encode({ ...options, entries, works })
}
