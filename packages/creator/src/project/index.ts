import { randomUUID } from 'node:crypto'
import { renameSync } from 'node:fs'
import {
	access,
	lstat,
	mkdir,
	readdir as readdirFs,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import {
	formatVersion,
	type ProjectDocument,
	projectFiles,
	type Series,
	workSchema,
} from '@novelive/format/model'
import { reconcileAuditedWrites } from '../editor/history/storage'
import { isFsError } from '../fs-error'
import {
	backfillSourceIndex,
	markSourceIndexBackfilled,
	needsSourceIndexBackfill,
} from '../source-index'
import { openProjectDatabase, ProjectTasks } from './database'
import { ProjectError } from './error'

export { ProjectError } from './error'

export function isProjectRelativePath(relative: string) {
	return relative
		.split('/')
		.every(
			(part) => part && part !== '.' && part !== '..' && !/[\\:\0]/.test(part),
		)
}

function projectPath(root: string, relative: string) {
	if (!isProjectRelativePath(relative)) {
		throw new Error(`Invalid relative project path: ${relative}`)
	}
	return join(root, ...relative.split('/'))
}

function assertContained(root: string, resolved: string, relative: string) {
	if (resolved !== root && !resolved.startsWith(`${root}${sep}`))
		throw new Error(`Project path escapes the project directory: ${relative}`)
}

// Resolves symlinks of every existing component of `path` and verifies the
// canonical result stays inside the canonical project root. Components that
// do not exist yet cannot be symlinks, so walking stops at the deepest
// existing ancestor and treats the remaining lexical tail as-is — except
// when a tail component is itself a symlink: realpath reports ENOENT both
// for a missing component and for a symlink whose target is missing or
// unreachable, so each ENOENT component is lstat'd; a symlink resolves its
// target lexically and the walk continues through the resolution, rejecting
// whenever it leaves the root. Operations through a truly dangling link
// fail at the filesystem anyway — this check exists so a link whose target
// appears later can never redirect a write outside the project.
async function assertProjectContainment(
	root: string,
	path: string,
	relative: string,
) {
	const canonicalRoot = await realpath(root)
	const segments: string[] = []
	let existing = path
	const redirects = new Set<string>()
	for (;;) {
		try {
			const resolved = await realpath(existing)
			assertContained(canonicalRoot, resolved, relative)
			if (segments.length)
				assertContained(canonicalRoot, join(resolved, ...segments), relative)
			return
		} catch (error) {
			if (isFsError(error, 'ELOOP'))
				// A symlink loop can never resolve to a real file, so no operation
				// through it can succeed; rejecting it as a containment violation
				// is both correct (the path is unusable) and safe (nothing inside
				// the project can legitimately loop).
				throw new Error(
					`Project path escapes the project directory: ${relative}`,
				)
			if (!isFsError(error, 'ENOENT')) throw error
			const link = await danglingSymlinkTarget(existing)
			if (link !== undefined) {
				// The component is a symlink realpath cannot resolve. Its parent
				// chain physically exists (lstat just succeeded through it), so
				// realpath of the parent cannot fail; resolving the target against
				// the canonical parent matches kernel semantics exactly (a relative
				// target climbs from the real directory, not the lexical spelling).
				// The walk continues through the resolution. A resolution that
				// revisits an earlier target is a symlink loop — realpath reports
				// ELOOP only when the loop itself is reached, while a loop entered
				// through a missing descendant surfaces as ENOENT, so the manual
				// resolution must detect it or spin forever. Looping links are dead
				// at the filesystem anyway, so rejecting loses nothing. A target
				// outside the root is rejected; inside the root it is walked like
				// any other path.
				const parent = await realpath(dirname(existing))
				const target = resolve(parent, link)
				if (redirects.has(target))
					throw new Error(
						`Project path escapes the project directory: ${relative}`,
					)
				redirects.add(target)
				assertContained(canonicalRoot, target, relative)
				existing = target
				continue
			}
			const parent = dirname(existing)
			if (parent === existing) throw error
			segments.unshift(existing.slice(parent.length + 1))
			existing = parent
		}
	}
}

// The link target of `path` when it is a symlink realpath cannot resolve
// (the target is missing or unreachable); undefined for anything else.
// lstat does not follow the link, so a genuine symlink is distinguishable
// from a missing component.
async function danglingSymlinkTarget(path: string) {
	try {
		const stat = await lstat(path)
		if (!stat.isSymbolicLink()) return undefined
		return await readlink(path)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

async function assertReadContained(root: string, relative: string) {
	await assertProjectContainment(root, projectPath(root, relative), relative)
}

async function assertWriteContained(root: string, relative: string) {
	// Writes create missing parent directories, so containment of the parent
	// chain is what matters; the file itself never needs to exist.
	await assertProjectContainment(
		root,
		dirname(projectPath(root, relative)),
		relative,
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

export class Project {
	readonly tasks: ProjectTasks

	private constructor(
		readonly root: string,
		readonly database: DatabaseSync,
	) {
		this.tasks = new ProjectTasks(database)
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
		const root = resolve(directory)
		await readDocument(root, projectFiles.series)
		const path = join(root, projectFiles.database)
		await access(path)
		const project = new Project(root, openProjectDatabase(path, false))
		// Materialize audited file writes whose database half committed but whose
		// file half never landed before the last close — the database is the
		// source of truth and the intent rows carry the full content.
		await reconcileAuditedWrites(project)
		if (needsSourceIndexBackfill(project.database)) {
			await backfillSourceIndex(project)
			markSourceIndexBackfilled(project.database)
		}
		return project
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
