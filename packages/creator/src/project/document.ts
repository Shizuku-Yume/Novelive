import { randomUUID } from 'node:crypto'
import { type BigIntStats, existsSync, renameSync } from 'node:fs'
import {
	mkdir,
	readdir as readdirFs,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import {
	formatVersion,
	migrateWorkSettings,
	type ProjectDocument,
	projectFiles,
	type Series,
	workSchema,
} from '@novelive/format/model'
import { assertRealpathContained, isProjectRelativePath } from '../containment'
import {
	DomainProjectError,
	type OpenedProjectCore,
	openProjectCore,
	type WorkStatus,
} from '../domain/project'
import { openProjectDatabase, registerProjectWork } from './database'
import { ProjectError } from './error'

function projectPath(root: string, relative: string) {
	if (!isProjectRelativePath(relative)) {
		throw new Error(`Invalid relative project path: ${relative}`)
	}
	return join(root, ...relative.split('/'))
}

const projectEscape = (relative: string) =>
	new Error(`Project path escapes the project directory: ${relative}`)

async function assertReadContained(root: string, relative: string) {
	await assertRealpathContained(
		root,
		projectPath(root, relative),
		relative,
		projectEscape,
	)
}

async function assertWriteContained(root: string, relative: string) {
	// Writes create missing parent directories, so containment of the parent
	// chain is what matters; the file itself never needs to exist.
	await assertRealpathContained(
		root,
		projectPath(root, relative),
		relative,
		projectEscape,
		{ mode: 'write' },
	)
}

function decode<T>(file: ProjectDocument<T>, input: unknown): T {
	if (input && typeof input === 'object') {
		if (
			'formatVersion' in input &&
			typeof input.formatVersion === 'number' &&
			input.formatVersion > formatVersion
		) {
			throw new ProjectError(
				'unsupported_format',
				file.path,
				`formatVersion ${input.formatVersion}; update the app`,
			)
		}
		if (
			file.schema === workSchema &&
			'minReaderVersion' in input &&
			typeof input.minReaderVersion === 'number' &&
			input.minReaderVersion > formatVersion
		) {
			throw new ProjectError(
				'unsupported_reader',
				file.path,
				`minReaderVersion ${input.minReaderVersion}; update the app`,
			)
		}
	}
	// 旧作品设置的字段迁移在校验之前做（visual-direction 任务 06）：旧
	// work.json 的 settings 没有 autoFinalize / confirmFirstChapter（必填），
	// 只有已删除的 `confirmWithReferences`；先映射补齐再校验，旧工程照常读。
	// 映射是确定性的纯函数，规则见 @novelive/format/model 的
	// migrateWorkSettings；写回编码也经过这里，但写回的值已是新形状，
	// 迁移幂等不改变它。
	if (file.schema === workSchema) {
		const candidate = input as { settings?: unknown }
		if (candidate.settings && typeof candidate.settings === 'object')
			candidate.settings = migrateWorkSettings(
				candidate.settings as Parameters<typeof migrateWorkSettings>[0],
			)
	}
	const result = compile(file.schema).validate(input)
	if (!result.ok) {
		throw new ProjectError(
			'invalid_document',
			file.path,
			JSON.stringify(result.errors),
		)
	}
	return result.value
}

async function readDocument<T>(
	root: string,
	file: ProjectDocument<T>,
): Promise<T> {
	await assertReadContained(root, file.path)
	const contents = await readFile(projectPath(root, file.path), 'utf8')
	let input: unknown
	try {
		input = JSON.parse(contents)
	} catch (cause) {
		throw new ProjectError('invalid_document', file.path, 'invalid JSON', {
			cause,
		})
	}
	return decode(file, input)
}

export function encodeProjectDocument<T>(
	file: ProjectDocument<T>,
	value: NoInfer<T>,
) {
	const json = JSON.stringify(value, null, '\t')
	decode(file, JSON.parse(json))
	return `${json}\n`
}
export function isDomainProjectDatabase(dbPath: string): boolean {
	if (!existsSync(dbPath)) return false
	try {
		const probe = new DatabaseSync(dbPath, { readOnly: true })
		try {
			const row = probe.prepare('PRAGMA user_version').get() as
				| { user_version?: number }
				| undefined
			if (row?.user_version !== 1) return false
			const hasSessionEntry = probe
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_entry' LIMIT 1",
				)
				.get()
			return hasSessionEntry !== undefined
		} finally {
			probe.close()
		}
	} catch {
		return false
	}
}

export class Project {
	private constructor(
		readonly root: string,
		readonly database: DatabaseSync,
	) {}

	registerWork(
		work: {
			workId: string
			title: string
			volumeId?: string
			status?: WorkStatus
		},
		createdAt?: number,
	) {
		registerProjectWork(this.database, work, createdAt)
	}
	static async create(directory: string, series: Series): Promise<Project> {
		const root = resolve(directory)
		decode(projectFiles.series, series)
		await mkdir(root)
		try {
			const project = new Project(
				root,
				openProjectDatabase(join(root, projectFiles.database), true),
			)
			try {
				await project.write(projectFiles.series, series)
				return project
			} catch (error) {
				// Cleanup path: the write failure itself propagates via the rethrow
				// below (and through the outer catch) — this only closes the database.
				project.close()
				throw error
			}
		} catch (error) {
			// Cleanup path: the creation failure itself propagates via the rethrow
			// below; this only removes the half-created project directory.
			await rm(root, { recursive: true, force: true })
			throw error
		}
	}

	static async open(directory: string): Promise<Project> {
		let opened: OpenedProjectCore
		try {
			opened = await openProjectCore(directory, {
				validateSeries: async (root) => {
					await readDocument(root, projectFiles.series)
				},
				requireDatabaseAccess: true,
			})
		} catch (error) {
			if (error instanceof DomainProjectError) {
				throw new ProjectError(
					error.code === 'unsupported_database'
						? 'unsupported_database'
						: 'invalid_document',
					error.target ?? join(resolve(directory), projectFiles.database),
					error.message,
					{ cause: error },
				)
			}
			throw error
		}
		return new Project(opened.root, opened.database)
	}

	read<T>(file: ProjectDocument<T>): Promise<T> {
		return readDocument(this.root, file)
	}

	async write<T>(file: ProjectDocument<T>, value: NoInfer<T>): Promise<void> {
		await this.writeFile(file.path, encodeProjectDocument(file, value))
	}

	async readFile(relative: string): Promise<Buffer> {
		await assertReadContained(this.root, relative)
		return readFile(projectPath(this.root, relative))
	}

	async listDirectory(relative: string): Promise<string[]> {
		await assertReadContained(this.root, relative)
		return readdirFs(projectPath(this.root, relative))
	}

	async removeFile(relative: string, options?: { recursive?: boolean }) {
		await assertWriteContained(this.root, relative)
		await rm(projectPath(this.root, relative), {
			force: true,
			recursive: options?.recursive ?? false,
		})
	}

	async statFile(relative: string): Promise<BigIntStats> {
		await assertReadContained(this.root, relative)
		return stat(projectPath(this.root, relative), { bigint: true })
	}

	async writeFile(
		relative: string,
		value: string | Uint8Array,
		install?: (rename: () => void) => boolean,
	): Promise<void> {
		await assertWriteContained(this.root, relative)
		const path = projectPath(this.root, relative)
		const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
		await mkdir(dirname(path), { recursive: true })
		await writeFile(temporary, value, { flag: 'wx' })
		try {
			if (!install) await rename(temporary, path)
			else if (!install(() => renameSync(temporary, path)))
				await rm(temporary, { force: true })
		} catch (error) {
			// Cleanup path: the install/rename failure itself propagates via the
			// rethrow below; this only removes the leftover temporary file.
			await rm(temporary, { force: true })
			throw error
		}
	}

	close() {
		this.database.close()
	}

	[Symbol.dispose]() {
		this.close()
	}
}
