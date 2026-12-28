import { existsSync } from 'node:fs'
import { access, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
	type ProjectDocument,
	projectFiles,
	type Series,
} from '@novelive/format/model'
import { invalidateChapterScenes } from './chapter-scenes'
import { assertProjectPathContained } from './containment'
import { openDomainDatabase } from './database'
import { DomainProjectError, isFsError } from './errors'
import { writeProjectFileAtomic } from './files'
import { KeyedSerialLock } from './locks'
import { openProjectCore, validateDomainDocument } from './recovery'
import { ProjectStore } from './store'
import { indexBibleDocument } from './stores/bible-index'

export class DomainProject {
	readonly store: ProjectStore
	readonly locks: KeyedSerialLock
	private closed = false

	private constructor(
		readonly root: string,
		readonly database: DatabaseSync,
	) {
		this.store = new ProjectStore(database)
		this.locks = new KeyedSerialLock(root)
	}

	static async create(
		directory: string,
		series: Series,
	): Promise<DomainProject> {
		const root = resolve(directory)
		validateDomainDocument(projectFiles.series, series)
		await mkdir(root)
		try {
			const database = openDomainDatabase(
				join(root, projectFiles.database),
				true,
			)
			const project = new DomainProject(root, database)
			try {
				await project.write(projectFiles.series, series)
				return project
			} catch (error) {
				project.close()
				throw error
			}
		} catch (error) {
			await rm(root, { recursive: true, force: true })
			throw error
		}
	}

	// 只读预览不运行恢复。冷库用 immutable 避免 SQLite 创建旁文件；
	// 有 WAL 时必须读取其中已提交的更改，不能忽略它读旧快照。
	static openReadOnly(directory: string): DomainProject {
		const root = resolve(directory)
		const path = join(root, projectFiles.database)
		const wal = existsSync(`${path}-wal`)
		if (wal && !existsSync(`${path}-shm`))
			throw new DomainProjectError(
				'conflict',
				'工程日志需要恢复，请先打开作品。',
			)
		const file = wal ? path : `${pathToFileURL(path).href}?immutable=1`
		return new DomainProject(root, new DatabaseSync(file, { readOnly: true }))
	}

	static async open(directory: string): Promise<DomainProject> {
		const { root, database } = await openProjectCore(directory)
		return new DomainProject(root, database)
	}

	async read<T>(file: ProjectDocument<T>): Promise<T> {
		const raw = await this.readFile(file.path)
		let parsed: unknown
		try {
			parsed = JSON.parse(raw.toString('utf8'))
		} catch (cause) {
			throw new DomainProjectError(
				'invalid_document',
				`Invalid JSON in ${file.path}`,
				file.path,
				{ cause },
			)
		}
		return validateDomainDocument(file, parsed)
	}

	async readOptional<T>(file: ProjectDocument<T>): Promise<T | undefined> {
		try {
			return await this.read(file)
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return undefined
			throw error
		}
	}

	async write<T>(
		file: ProjectDocument<T>,
		value: NoInfer<T>,
		signal?: AbortSignal,
	): Promise<void> {
		const json = JSON.stringify(value, null, '\t')
		validateDomainDocument(file, JSON.parse(json))
		await this.writeFile(file.path, `${json}\n`, signal)
	}

	async withFileRollback<T>(
		signal: AbortSignal | undefined,
		apply: (
			files: Pick<DomainProject, 'write' | 'writeFile' | 'removeFile'>,
		) => Promise<T>,
	): Promise<T> {
		const undo: Array<{ path: string; previous?: Buffer }> = []
		const change = async (path: string, mutate: () => Promise<void>) => {
			let previous: Buffer | undefined
			try {
				previous = await this.readFile(path)
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
			}
			signal?.throwIfAborted()
			await mutate()
			undo.push({ path, previous })
			signal?.throwIfAborted()
		}
		try {
			signal?.throwIfAborted()
			return await apply({
				write: (doc, value) =>
					change(doc.path, () => this.write(doc, value, signal)),
				writeFile: (path, value) =>
					change(path, () => this.writeFile(path, value, signal)),
				removeFile: (path) =>
					change(path, () => this.removeFile(path, { signal })),
			})
		} catch (error) {
			for (const { path, previous } of undo.reverse()) {
				if (previous === undefined) await this.removeFile(path)
				else await this.writeFile(path, previous)
			}
			throw error
		}
	}

	async readFile(relative: string): Promise<Buffer> {
		const abs = await assertProjectPathContained(this.root, relative, 'read')
		return readFile(abs)
	}

	async writeFile(
		relative: string,
		value: string | Uint8Array,
		signal?: AbortSignal,
	): Promise<void> {
		await writeProjectFileAtomic(this.root, relative, value, { signal })
		if (relative.endsWith('.json'))
			this.store.runInTransaction(() =>
				indexBibleDocument(this.database, relative, value),
			)
	}

	async listDirectory(relative: string): Promise<string[]> {
		const abs = await assertProjectPathContained(this.root, relative, 'read')
		return readdir(abs)
	}

	async removeFile(
		relative: string,
		options?: { recursive?: boolean; signal?: AbortSignal },
	): Promise<void> {
		options?.signal?.throwIfAborted()
		const abs = await assertProjectPathContained(this.root, relative, 'write')
		options?.signal?.throwIfAborted()
		await rm(abs, {
			force: true,
			recursive: options?.recursive ?? false,
		})
		invalidateChapterScenes(
			this.root,
			options?.recursive ? undefined : relative,
		)
		if (options?.recursive)
			this.database
				.prepare('DELETE FROM bible_object WHERE substr(path,1,length(?)+1)=?')
				.run(relative, relative + '/')
		indexBibleDocument(this.database, relative, null)
	}

	async exists(relative: string): Promise<boolean> {
		const abs = await assertProjectPathContained(this.root, relative, 'read')
		try {
			await access(abs)
			return true
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return false
			throw error
		}
	}

	close(): void {
		if (this.closed) return
		this.closed = true
		invalidateChapterScenes(this.root)
		this.database.close()
	}

	[Symbol.dispose](): void {
		this.close()
	}
}
