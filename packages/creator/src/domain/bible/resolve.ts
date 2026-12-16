import { dirname } from 'node:path'
import {
	type Character,
	type ForeshadowingEntry,
	type Glossary,
	type Location,
	overlayEntries,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type Relation,
	type Style,
	type TimelineEntry,
} from '@novelive/format/model'
import { type DomainProject, isFsError } from '../project'

export type BibleCollectionName =
	| 'character'
	| 'location'
	| 'relation'
	| 'timeline'
	| 'foreshadowing'
	| 'style'
	| 'glossary'

export type GlossaryEntry = Glossary['entries'][number]

export interface ScopedBible {
	character: Character[]
	location: Location[]
	relation: Relation[]
	timeline: TimelineEntry[]
	foreshadowing: ForeshadowingEntry[]
	style: Style[]
	glossary: GlossaryEntry[]
}

export type BibleProvenance = {
	[K in BibleCollectionName]: Record<string, ProjectScope['level']>
}

export interface ResolvedBible extends ScopedBible {
	provenance: BibleProvenance
}

const ENTRY_JSON_RE = /^[a-z0-9][a-z0-9_-]*\.json$/

export function scopeLevels(scope: ProjectScope): ProjectScope[] {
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

async function readCollectionEntries<T>(
	project: DomainProject,
	doc: ProjectDocument<{ entries: T[] }>,
): Promise<T[]> {
	return (await project.readOptional(doc))?.entries ?? []
}

async function readDirectoryEntries<T>(
	project: DomainProject,
	docForId: (id: string) => ProjectDocument<{ entries: T[] }>,
): Promise<T[]> {
	const dir = dirname(docForId('entry').path)
	let names: string[]
	try {
		names = await project.listDirectory(dir)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return []
		throw error
	}
	const entryIds = names
		.filter((name) => ENTRY_JSON_RE.test(name))
		.sort()
		.map((name) => name.slice(0, -5))
	const files = await Promise.all(
		entryIds.map((id) => readCollectionEntries(project, docForId(id))),
	)
	return files.flat()
}

function buildProvenance<T extends { id: string }>(
	levels: readonly { scope: ProjectScope; entries: readonly T[] }[],
): Record<string, ProjectScope['level']> {
	const provenance: Record<string, ProjectScope['level']> = {}
	for (const { scope, entries } of levels) {
		for (const entry of entries) {
			provenance[entry.id] = scope.level
		}
	}
	return provenance
}

export async function readScopedBible(
	project: DomainProject,
	scope: ProjectScope,
): Promise<ScopedBible> {
	const [
		character,
		location,
		relation,
		timeline,
		foreshadowing,
		style,
		glossary,
	] = await Promise.all([
		readDirectoryEntries(project, (id) => projectFiles.character(scope, id)),
		readDirectoryEntries(project, (id) => projectFiles.location(scope, id)),
		readCollectionEntries(project, projectFiles.relations(scope)),
		readCollectionEntries(project, projectFiles.timeline(scope)),
		readCollectionEntries(project, projectFiles.foreshadowing(scope)),
		readCollectionEntries(project, projectFiles.style(scope)),
		readCollectionEntries(project, projectFiles.glossary(scope)),
	])
	return {
		character,
		location,
		relation,
		timeline,
		foreshadowing,
		style,
		glossary,
	}
}

export async function resolveInheritedBible(
	project: DomainProject,
	scope: ProjectScope = { level: 'series' },
): Promise<ResolvedBible> {
	const scopes = scopeLevels(scope)
	const scoped = await Promise.all(
		scopes.map(async (levelScope) => ({
			scope: levelScope,
			bible: await readScopedBible(project, levelScope),
		})),
	)
	return {
		character: overlayEntries(...scoped.map((item) => item.bible.character)),
		location: overlayEntries(...scoped.map((item) => item.bible.location)),
		relation: overlayEntries(...scoped.map((item) => item.bible.relation)),
		timeline: overlayEntries(...scoped.map((item) => item.bible.timeline)),
		foreshadowing: overlayEntries(
			...scoped.map((item) => item.bible.foreshadowing),
		),
		style: overlayEntries(...scoped.map((item) => item.bible.style)),
		glossary: overlayEntries(...scoped.map((item) => item.bible.glossary)),
		provenance: {
			character: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.character,
				})),
			),
			location: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.location,
				})),
			),
			relation: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.relation,
				})),
			),
			timeline: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.timeline,
				})),
			),
			foreshadowing: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.foreshadowing,
				})),
			),
			style: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.style,
				})),
			),
			glossary: buildProvenance(
				scoped.map((item) => ({
					scope: item.scope,
					entries: item.bible.glossary,
				})),
			),
		},
	}
}

export async function resolveEffectiveCharacter(
	project: DomainProject,
	scope: ProjectScope,
	characterId: string,
): Promise<
	{ entry: Character; provenance: ProjectScope['level'] } | undefined
> {
	const scopes = scopeLevels(scope)
	const levels = await Promise.all(
		scopes.map(async (levelScope) => ({
			scope: levelScope,
			entries: await readCollectionEntries(
				project,
				projectFiles.character(levelScope, characterId),
			),
		})),
	)
	let resolved: Character | undefined
	let provenance: ProjectScope['level'] | undefined
	for (const level of levels) {
		for (const entry of level.entries) {
			if (entry.id === characterId) {
				resolved = entry
				provenance = level.scope.level
			}
		}
	}
	if (!resolved || !provenance) return undefined
	return { entry: resolved, provenance }
}

export async function resolveEffectiveLocation(
	project: DomainProject,
	scope: ProjectScope,
	locationId: string,
): Promise<{ entry: Location; provenance: ProjectScope['level'] } | undefined> {
	const scopes = scopeLevels(scope)
	const levels = await Promise.all(
		scopes.map(async (levelScope) => ({
			scope: levelScope,
			entries: await readCollectionEntries(
				project,
				projectFiles.location(levelScope, locationId),
			),
		})),
	)
	let resolved: Location | undefined
	let provenance: ProjectScope['level'] | undefined
	for (const level of levels) {
		for (const entry of level.entries) {
			if (entry.id === locationId) {
				resolved = entry
				provenance = level.scope.level
			}
		}
	}
	if (!resolved || !provenance) return undefined
	return { entry: resolved, provenance }
}
