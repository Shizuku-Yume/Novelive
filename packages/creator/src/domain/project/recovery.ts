import { access, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { compile, type Schema, type Validator } from '@earendil-works/pi-schema'
import {
	formatVersion,
	type ProjectDocument,
	projectFiles,
	workSchema,
} from '@novelive/format/model'
import { packageReaderVersion } from '@novelive/format/package'
import { assertProjectPathContained } from './containment'
import { openDomainDatabase } from './database'
import { dispatchExecutions } from './dispatch'
import { DomainProjectError } from './errors'
import { type AuditedFileProject, reconcilePendingIntents } from './files'
import { artRegistryResource, withResourceLock } from './locks'

const validatorCache = new WeakMap<Schema<unknown>, Validator<unknown>>()

export function validateDomainDocument<T>(
	file: ProjectDocument<T>,
	input: unknown,
): T {
	if (input && typeof input === 'object') {
		if (
			'formatVersion' in input &&
			typeof input.formatVersion === 'number' &&
			input.formatVersion > formatVersion
		) {
			throw new DomainProjectError(
				'invalid_document',
				`Unsupported formatVersion ${input.formatVersion} in ${file.path}`,
				file.path,
			)
		}
		if (
			file.schema === workSchema &&
			'minReaderVersion' in input &&
			typeof input.minReaderVersion === 'number' &&
			input.minReaderVersion > packageReaderVersion
		) {
			throw new DomainProjectError(
				'invalid_document',
				`Unsupported minReaderVersion ${input.minReaderVersion} in ${file.path}`,
				file.path,
			)
		}
	}
	let validator = validatorCache.get(file.schema as Schema<unknown>)
	if (!validator) {
		validator = compile(file.schema as Schema<unknown>)
		validatorCache.set(file.schema as Schema<unknown>, validator)
	}
	const result = validator.validate(input)
	if (!result.ok) {
		throw new DomainProjectError(
			'invalid_document',
			`Invalid document ${file.path}: ${JSON.stringify(result.errors)}`,
			file.path,
		)
	}
	return result.value as T
}

async function readAndValidateSeries(root: string): Promise<void> {
	const seriesAbs = await assertProjectPathContained(
		root,
		projectFiles.series.path,
		'read',
	)
	const seriesRaw = await readFile(seriesAbs, 'utf8')
	let seriesJson: unknown
	try {
		seriesJson = JSON.parse(seriesRaw)
	} catch (cause) {
		throw new DomainProjectError(
			'invalid_document',
			`Invalid JSON in ${projectFiles.series.path}`,
			projectFiles.series.path,
			{ cause },
		)
	}
	validateDomainDocument(projectFiles.series, seriesJson)
}

/**
 * Startup reconciliation for audited writes (audit R13): rows left in
 * `file_write_intent` are writes whose database half committed but whose
 * file half never completed — a crash or a failed write between the two.
 * The database is the source of truth and the row carries the full content,
 * so materializing the file is always safe, even when the file write did
 * land before the crash: the content is identical. Only the newest
 * intent per path may be installed; SQLite serializes the final check
 * and rename with new commits even across separate project connections.
 */
export function reconcileAuditedWrites(
	project: AuditedFileProject,
	matches: (path: string) => boolean = () => true,
	ownerOnly = false,
): Promise<number> {
	return reconcilePendingIntents(project, matches, ownerOnly)
}

export function recoverOwnerAuditedWrites(
	project: AuditedFileProject,
): Promise<number> {
	return withResourceLock(project, artRegistryResource, () =>
		reconcileAuditedWrites(project, undefined, true),
	)
}

export type ProjectRecoveryResult = {
	readonly reconciledWrites: number
}

/**
 * Single crash-recovery entry point invoked once whenever a project is opened
 * through `openProjectCore` (used by both `DomainProject.open` and `Project.open`).
 */
async function recoverProject(
	project: AuditedFileProject,
): Promise<ProjectRecoveryResult> {
	const reconciledWrites = await reconcileAuditedWrites(project)
	dispatchExecutions(project.database)
	return { reconciledWrites }
}

export type OpenProjectCoreOptions = {
	readonly validateSeries?: (root: string) => Promise<void>
	readonly requireDatabaseAccess?: boolean
}

export type OpenedProjectCore = {
	readonly root: string
	readonly database: DatabaseSync
	readonly recovery: ProjectRecoveryResult
}

/**
 * Unified project open + crash recovery path shared by both `DomainProject.open`
 * and `Project.open`. Validates `series.json`, opens `project.db`, and runs
 * `recoverProject` exactly once, closing the database if recovery fails.
 */
export async function openProjectCore(
	directory: string,
	options?: OpenProjectCoreOptions,
): Promise<OpenedProjectCore> {
	const root = resolve(directory)
	if (options?.validateSeries) {
		await options.validateSeries(root)
	} else {
		await readAndValidateSeries(root)
	}
	const dbPath = join(root, projectFiles.database)
	if (options?.requireDatabaseAccess) {
		await access(dbPath)
	}
	const database = openDomainDatabase(dbPath, false)
	try {
		const recovery = await recoverProject({
			root,
			database,
			readFile: async (relative) => {
				const abs = await assertProjectPathContained(root, relative, 'read')
				return readFile(abs)
			},
		})
		return { root, database, recovery }
	} catch (error) {
		database.close()
		throw error
	}
}
