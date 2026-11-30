import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
	type Character,
	type ForeshadowingEntry,
	formatVersion,
	type GlossaryPatch,
	type Location,
	type ProjectDocument,
	type ProjectScope,
	projectFiles,
	type Relation,
	type Style,
	type TimelineEntry,
} from '@novelive/format/model'
import { reconcileAuditedWrites } from '../../editor/history/storage'
import type { Project } from '../../project'
import { resolveBible } from '../../project/series/resolve'

/**
 * Bible reading: the series-scope collection loaders (committed and staged),
 * the scoped resolver entry point, per-entry base revisions, and the
 * file-exists narrow used across the editor and pipeline.
 */

export type Bible = {
	character: Character[]
	relation: Relation[]
	location: Location[]
	timeline: TimelineEntry[]
	foreshadowing: ForeshadowingEntry[]
	style: Style[]
	glossary: GlossaryPatch
}

type Collection<T> = { formatVersion: typeof formatVersion; entries: T[] }
const scope = { level: 'series' } as const

export function bibleEntryBases(bible: Bible) {
	return (Object.keys(bible) as (keyof Bible)[]).flatMap((kind) =>
		[...new Set(bible[kind].map(({ id }) => id))].map((id) => ({
			kind,
			id,
			revision: createHash('sha256')
				.update(JSON.stringify(bible[kind].filter((entry) => entry.id === id)))
				.digest('hex'),
		})),
	)
}

export async function existing<T>(
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read()
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
			return undefined
		throw error
	}
}


export async function readBible(
	project: Project,
	targetScope?: ProjectScope,
): Promise<Bible> {
	if (targetScope) return resolveBible(project, targetScope)
	return readSeriesBible(project)
}


export async function readSeriesBible(
	project: Project,
	staged?: ReadonlyMap<string, string>,
): Promise<Bible> {
	const collection = async <T>(file: ProjectDocument<Collection<T>>) => {
		const content = staged?.get(file.path)
		return content === undefined
			? ((await existing(() => project.read(file)))?.entries ?? [])
			: (JSON.parse(content) as Collection<T>).entries
	}
	async function directory<T>(
		name: string,
		file: (id: string) => ProjectDocument<Collection<T>>,
	) {
		const names = await existing(() =>
			readdir(join(project.root, 'bible', name), { withFileTypes: true }),
		)
		const prefix = `bible/${name}/`
		const ids = new Set(
			[
				...(names ?? [])
					.filter((entry) => entry.isFile())
					.map(({ name }) => name),
				...[...(staged?.keys() ?? [])]
					.filter((path) => path.startsWith(prefix))
					.map((path) => path.slice(prefix.length)),
			].flatMap((fileName) =>
				/^[a-z0-9][a-z0-9_-]*\.json$/.test(fileName)
					? [fileName.slice(0, -5)]
					: [],
			),
		)
		return (
			await Promise.all([...ids].sort().map((id) => collection(file(id))))
		).flat()
	}
	const [
		character,
		relation,
		location,
		timeline,
		foreshadowing,
		style,
		glossary,
	] = await Promise.all([
		directory('characters', (id) => projectFiles.character(scope, id)),
		collection(projectFiles.relations(scope)),
		directory('locations', (id) => projectFiles.location(scope, id)),
		collection(projectFiles.timeline(scope)),
		collection(projectFiles.foreshadowing(scope)),
		collection(projectFiles.style(scope)),
		collection(projectFiles.glossary(scope)),
	])
	return {
		character,
		relation,
		location,
		timeline,
		foreshadowing,
		style,
		glossary,
	}
}


export async function readCommittedBible(project: Project) {
	await reconcileAuditedWrites(project, (path) => path.startsWith('bible/'))
	return readBible(project)
}
