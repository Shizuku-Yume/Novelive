import { isDeepStrictEqual } from 'node:util'
import { overlayEntries, projectFiles } from '@novelive/format/model'
import type { DomainProject } from '../project'
import { type ScopedBible, scopeLevels } from './resolve'

export type StaleAssetFamily = 'character' | 'location'

export interface StalePrefix {
	prefix: string
	family: StaleAssetFamily
}

export type VisualBibleSnapshot = Pick<ScopedBible, 'character' | 'location'>

function legacyDescription(entry: object): string | undefined {
	if ('description' in entry && typeof entry.description === 'string') {
		return entry.description
	}
	return undefined
}

function computeStalePrefixes(
	before: VisualBibleSnapshot,
	after: VisualBibleSnapshot,
): StalePrefix[] {
	const prefixes: StalePrefix[] = []

	for (const character of before.character) {
		const next = after.character.find((entry) => entry.id === character.id)
		if (
			!next ||
			!isDeepStrictEqual(character.appearance, next.appearance) ||
			!isDeepStrictEqual(character.figure, next.figure) ||
			legacyDescription(character) !== legacyDescription(next)
		) {
			prefixes.push({ prefix: `${character.id}/`, family: 'character' })
			continue
		}
		for (const costume of character.costumes ?? []) {
			const nextCostume = next.costumes?.find(
				(entry) => entry.id === costume.id,
			)
			if (!nextCostume || costume.description !== nextCostume.description) {
				prefixes.push({
					prefix: `${character.id}/${costume.id}/`,
					family: 'character',
				})
			}
		}
	}

	for (const location of before.location) {
		const next = after.location.find((entry) => entry.id === location.id)
		if (!next || location.description !== next.description) {
			prefixes.push({ prefix: `${location.id}/`, family: 'location' })
			continue
		}
		for (const variant of location.variants ?? []) {
			const nextVariant = next.variants?.find(
				(entry) => entry.id === variant.id,
			)
			if (!nextVariant || variant.description !== nextVariant.description) {
				prefixes.push({
					prefix: `${location.id}/${variant.id}/`,
					family: 'location',
				})
			}
		}
	}

	return prefixes
}

function matchesStalePrefix(
	assetId: string,
	family: StaleAssetFamily,
	prefixes: readonly StalePrefix[],
): boolean {
	const normalized = `${assetId}/`
	return prefixes.some(
		(target) =>
			target.family === family && normalized.startsWith(target.prefix),
	)
}

function depictsStale(
	depicts: { characters?: readonly string[]; location?: string },
	prefixes: readonly StalePrefix[],
): boolean {
	const under = (id: string, family: StaleAssetFamily) =>
		prefixes.some(
			(target) =>
				target.family === family &&
				(`${id}/`.startsWith(target.prefix) ||
					target.prefix.startsWith(`${id}/`)),
		)
	return (
		(depicts.characters?.some((id) => under(id, 'character')) ?? false) ||
		(depicts.location !== undefined && under(depicts.location, 'location'))
	)
}

async function loadRegistryDepictsFallback(
	project: DomainProject,
	volumeId: string,
	workId: string,
): Promise<Map<string, { characters: readonly string[]; location?: string }>> {
	const scopes = scopeLevels({ level: 'work', volumeId, workId })
	const registries = await Promise.all(
		scopes.map(
			async (scope) =>
				(await project.readOptional(projectFiles.assetRegistry(scope)))
					?.entries ?? [],
		),
	)
	const map = new Map<
		string,
		{ characters: readonly string[]; location?: string }
	>()
	for (const entry of overlayEntries(...registries)) {
		if (entry.type === 'cg' && entry.depicts) {
			map.set(entry.id, entry.depicts)
		}
	}
	return map
}

export async function prepareVisualStaleness(
	project: DomainProject,
	input: {
		workId: string
		volumeId?: string
		before: VisualBibleSnapshot
		after: VisualBibleSnapshot
		signal?: AbortSignal
	},
): Promise<() => string[]> {
	const prefixes = computeStalePrefixes(input.before, input.after)
	if (prefixes.length === 0) return () => []

	const assets = project.store.listAssets(input.workId)
	const hasCgWithoutDepicts = assets.some(
		(asset) =>
			asset.kind === 'cg' && asset.status === 'drawn' && !asset.depicts,
	)
	const fallbackDepicts =
		hasCgWithoutDepicts && input.volumeId
			? await loadRegistryDepictsFallback(project, input.volumeId, input.workId)
			: undefined

	input.signal?.throwIfAborted()
	return () => {
		const staleAssetIds: string[] = []
		for (const asset of project.store.listAssets(input.workId)) {
			if (asset.status !== 'drawn') continue
			let isStale = false
			if (asset.kind === 'character' || asset.kind === 'expression') {
				isStale = matchesStalePrefix(asset.assetId, 'character', prefixes)
			} else if (asset.kind === 'location' || asset.kind === 'variant') {
				isStale = matchesStalePrefix(asset.assetId, 'location', prefixes)
			} else if (asset.kind === 'cg') {
				const depicts = asset.depicts ?? fallbackDepicts?.get(asset.assetId)
				if (depicts) {
					isStale = depictsStale(depicts, prefixes)
				}
			}
			if (isStale) {
				input.signal?.throwIfAborted()
				project.store.updateAssetStatus(input.workId, asset.assetId, 'stale', {
					bumpRevision: true,
				})
				staleAssetIds.push(asset.assetId)
			}
		}
		return staleAssetIds
	}
}
