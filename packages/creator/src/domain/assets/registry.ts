import type { DatabaseSync } from 'node:sqlite'
import {
	type AssetRegistry,
	type Character,
	formatVersion,
	overlayEntries,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
} from '@novelive/format/model'
import {
	type AssetDepicts,
	type AssetKind,
	type DomainProject,
	isFsError,
} from '../project'

export type AssetRegistryReader = {
	read<T>(file: ProjectDocument<T>): Promise<T>
	readOptional?<T>(file: ProjectDocument<T>): Promise<T | undefined>
	database?: DatabaseSync
}

export interface ResolvedWorkAsset {
	entry: {
		id: string
		type: AssetKind
		path: string
		status: string
		depicts?: AssetDepicts
		aliases: string[]
	}
	assetRow: { status: string; revision: number } | null
	targetRevision: number
}

async function readOptionalDoc<T>(
	project: AssetRegistryReader,
	doc: ProjectDocument<T>,
): Promise<T | undefined> {
	if (project.readOptional) return project.readOptional(doc)
	try {
		return await project.read(doc)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}
export type AssetRegistryEntry = AssetRegistry['entries'][number]

export interface ResolvedAssetRegistry {
	registry: AssetRegistry
	provenance: Record<string, ProjectScope['level']>
}

function scopeLevels(scope: ProjectScope): ProjectScope[] {
	if (scope.level === 'series') {
		return [{ level: 'series' }]
	}
	if (scope.level === 'volume') {
		return [{ level: 'series' }, { level: 'volume', volumeId: scope.volumeId }]
	}
	return [
		{ level: 'series' },
		{ level: 'volume', volumeId: scope.volumeId },
		scope,
	]
}

/** 立绘带上角色的身高比例，播放器据此决定大小。 */
export function withStature<T extends AssetRegistry['entries'][number]>(
	entries: readonly T[],
	characters: readonly Character[],
): T[] {
	const statures = new Map(characters.map((c) => [c.id, c.stature]))
	return entries.map((entry) => {
		const stature =
			entry.type === 'character' || entry.type === 'expression'
				? statures.get(entry.id.split('/')[0])
				: undefined
		return stature === undefined ? entry : { ...entry, stature }
	})
}

/** 名牌跟着当前设定走；没有建设定的路人沿用发布时的名字。 */
export function withNames(
	published: Readonly<Record<string, string>>,
	characters: readonly Character[],
): Record<string, string> {
	const current = new Map(characters.map((c) => [c.id, c.name]))
	return Object.fromEntries(
		Object.entries(published).map(([id, name]) => [
			id,
			current.get(id) ?? name,
		]),
	)
}

export async function resolveInheritedAssetRegistry(
	project: AssetRegistryReader,
	scope: ProjectScope,
): Promise<ResolvedAssetRegistry> {
	const scopes = scopeLevels(scope)
	const levels = await Promise.all(
		scopes.map(async (levelScope) => ({
			scope: levelScope,
			entries:
				(await readOptionalDoc(project, projectFiles.assetRegistry(levelScope)))
					?.entries ?? [],
		})),
	)
	const provenance: Record<string, ProjectScope['level']> = {}
	for (const level of levels) {
		for (const entry of level.entries) {
			provenance[entry.id] = level.scope.level
		}
	}
	return {
		registry: {
			formatVersion,
			entries: overlayEntries(...levels.map((level) => level.entries)),
		},
		provenance,
	}
}

/**
 * Resolves one asset for a work across series → volume → work registries and
 * the `asset` table (matching the full asset set listed by `crew.rework.scope`).
 */
export async function resolveWorkAsset(
	project: AssetRegistryReader & { database: DatabaseSync },
	scope: { volumeId: string; workId: string },
	assetId: string,
): Promise<ResolvedWorkAsset | undefined> {
	const { registry } = await resolveInheritedAssetRegistry(project, {
		level: 'work',
		volumeId: scope.volumeId,
		workId: scope.workId,
	})
	const registryEntry = registry.entries.find(({ id }) => id === assetId)
	const row = project.database
		.prepare(
			'SELECT kind, file_path, status, revision, depicts_json FROM asset WHERE work_id = ? AND asset_id = ?',
		)
		.get(scope.workId, assetId) as
		| {
				kind: AssetKind
				file_path: string
				status: string
				revision: number
				depicts_json: string | null
		  }
		| undefined
	const assetRow = row
		? { status: String(row.status), revision: Number(row.revision) }
		: null
	if (registryEntry) {
		return {
			entry: registryEntry,
			assetRow,
			targetRevision: assetRow?.revision ?? 0,
		}
	}
	if (!row) return undefined
	return {
		entry: {
			id: assetId,
			type: row.kind,
			path: String(row.file_path),
			status: String(row.status),
			...(row.depicts_json
				? { depicts: JSON.parse(String(row.depicts_json)) as AssetDepicts }
				: {}),
			aliases: [],
		},
		assetRow,
		targetRevision: assetRow?.revision ?? 0,
	}
}

export function withWorkAssetRegistryLock<T>(
	project: DomainProject,
	workId: string,
	apply: () => Promise<T>,
): Promise<T> {
	return project.locks.withLock(`asset-registry:${workId}`, apply)
}

export async function upsertWorkAssetRegistryEntry(
	project: DomainProject,
	scope: Extract<ProjectScope, { level: 'work' }>,
	entry: AssetRegistryEntry,
	signal?: AbortSignal,
	fileWriter?: Pick<DomainProject, 'write'>,
): Promise<AssetRegistry> {
	// Rollback callers hold this lock until both file and database changes settle.
	if (!fileWriter) {
		return withWorkAssetRegistryLock(project, scope.workId, () =>
			upsertWorkAssetRegistryEntry(project, scope, entry, signal, project),
		)
	}
	const doc = projectFiles.assetRegistry(scope)
	const existing = await project.readOptional(doc)
	signal?.throwIfAborted()
	const current = existing?.entries ?? []
	const index = current.findIndex((item) => item.id === entry.id)
	const nextEntries =
		index === -1
			? [...current, entry]
			: current.map((item, idx) => (idx === index ? entry : item))
	const nextRegistry: AssetRegistry = {
		formatVersion,
		entries: nextEntries,
	}
	signal?.throwIfAborted()
	await fileWriter.write(doc, nextRegistry, signal)
	return nextRegistry
}
