import { isDeepStrictEqual } from 'node:util'
import { type ProjectScope, projectFiles } from '@novelive/format/model'
import type { Project } from '../../project'
import { existing, type readBible } from '../../synthesis/patch'

type Bible = Awaited<ReturnType<typeof readBible>>
type Family = 'character' | 'location' | 'cg'

function characterDescription(character: Bible['character'][number]) {
	if ('description' in character && typeof character.description === 'string')
		return character.description
}

function stalePrefixes(before: Bible, after: Bible) {
	const prefixes: { prefix: string; family: Family }[] = []
	for (const character of before.character) {
		const next = after.character.find(({ id }) => id === character.id)
		if (
			!next ||
			!isDeepStrictEqual(character.appearance, next.appearance) ||
			characterDescription(character) !== characterDescription(next)
		)
			prefixes.push({ prefix: `${character.id}/`, family: 'character' })
		else
			for (const costume of character.costumes ?? []) {
				if (
					costume.description !==
					next.costumes?.find(({ id }) => id === costume.id)?.description
				)
					prefixes.push({
						prefix: `${character.id}/${costume.id}/`,
						family: 'character',
					})
			}
	}
	for (const location of before.location) {
		if (
			location.description !==
			after.location.find(({ id }) => id === location.id)?.description
		)
			prefixes.push({ prefix: `${location.id}/`, family: 'location' })
	}
	return prefixes
}

export async function propagateStaleness(
	project: Project,
	before: Bible,
	after: Bible,
) {
	;(await prepareStaleness(project, before, after))()
}

export async function prepareStaleness(
	project: Project,
	before: Bible,
	after: Bible,
) {
	const prefixes = stalePrefixes(before, after)
	if (!prefixes.length) return () => {}
	const matches = (id: string, family: Family) =>
		prefixes.some(
			(target) => target.family === family && id.startsWith(target.prefix),
		)
	// A recorded dependency is stale when either id nests inside the other:
	// the character-level prefix `ada/` covers every pin of ada, the pin
	// `ada/uniform` covers its own costume-level prefix, and an unpinned
	// character dependency yields to any of the character's costume prefixes.
	const under = (id: string, family: Family) =>
		prefixes.some(
			(target) =>
				target.family === family &&
				(`${id}/`.startsWith(target.prefix) ||
					target.prefix.startsWith(`${id}/`)),
		)
	const depictsStale = (depicts: {
		characters: readonly string[]
		location?: string
	}) =>
		depicts.characters.some((id) => under(id, 'character')) ||
		(depicts.location !== undefined && under(depicts.location, 'location'))
	const families = new Map<string, Family>()
	const cgDepicts = new Map<
		string,
		{ characters: readonly string[]; location?: string }
	>()
	const registrations: {
		workId: string
		id: string
		kind: 'base' | 'variant' | 'cg'
	}[] = []
	// Scopes iterate in registry-resolution order — series first, then volume,
	// then work — so a narrower-scope entry's depiction record overrides a
	// wider-scope entry of the same id, as resolution would.
	const series = await project.read(projectFiles.series)
	const volumes: { volumeId: string; workIds: string[] }[] = []
	const allWorks: string[] = []
	for (const volumeId of series.volumeIds) {
		const { workIds } = await project.read(projectFiles.volume(volumeId))
		allWorks.push(...workIds)
		volumes.push({ volumeId, workIds })
	}
	const scopes: { scope: ProjectScope; workIds: string[] }[] = [
		{ scope: { level: 'series' }, workIds: allWorks },
		...volumes.flatMap(({ volumeId, workIds }) => [
			{ scope: { level: 'volume' as const, volumeId }, workIds },
			...workIds.map((workId) => ({
				scope: { level: 'work' as const, volumeId, workId },
				workIds: [workId],
			})),
		]),
	]
	for (const { scope, workIds } of scopes) {
		const registry = await existing(() =>
			project.read(projectFiles.assetRegistry(scope)),
		)
		for (const entry of registry?.entries ?? []) {
			const family =
				entry.type === 'character' || entry.type === 'expression'
					? 'character'
					: entry.type === 'cg'
						? 'cg'
						: 'location'
			// Only ids under a stale prefix can match below; others need no family.
			if (prefixes.some(({ prefix }) => entry.id.startsWith(prefix)))
				for (const workId of workIds)
					families.set(`${workId}/${entry.id}`, family)
			if (entry.type === 'cg' && entry.depicts)
				for (const workId of workIds)
					cgDepicts.set(`${workId}/${entry.id}`, entry.depicts)
			if (entry.status !== 'drawn') continue
			if (entry.type === 'cg') {
				// CGs carry no character/location prefix; they go stale only
				// through their recorded dependencies. Entries registered before
				// the record existed have none and never go stale.
				if (!entry.depicts || !depictsStale(entry.depicts)) continue
				for (const workId of workIds)
					registrations.push({ workId, id: entry.id, kind: 'cg' })
				continue
			}
			if (!matches(entry.id, family)) continue
			for (const workId of workIds)
				registrations.push({
					workId,
					id: entry.id,
					kind:
						entry.type === 'expression' || entry.type === 'variant'
							? 'variant'
							: 'base',
				})
		}
	}
	return () => {
		for (const { workId, id, kind } of registrations)
			project.database
				.prepare(`INSERT OR IGNORE INTO asset (work_id, asset_key, kind, status)
					SELECT ?, ?, ?, 'drawn' WHERE EXISTS (SELECT 1 FROM work WHERE work_id = ?)`)
				.run(workId, id, kind, workId)
		const assets = project.database
			.prepare(
				"SELECT work_id, asset_key, kind FROM asset WHERE status IN ('drawn','stale')",
			)
			.all()
		for (const asset of assets) {
			const id = String(asset.asset_key)
			const stale =
				asset.kind === 'cg'
					? depictsStale(
							cgDepicts.get(`${asset.work_id}/${id}`) ?? {
								characters: [],
							},
						)
					: matches(
							id,
							families.get(`${asset.work_id}/${id}`) ??
								(id.split('/').length === 3 ? 'character' : 'location'),
						)
			if (stale)
				project.database
					.prepare(
						"UPDATE asset SET status = 'stale' WHERE work_id = ? AND asset_key = ?",
					)
					.run(asset.work_id, asset.asset_key)
		}
	}
}
