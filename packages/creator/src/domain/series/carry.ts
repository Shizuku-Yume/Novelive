import {
	type AssetRegistry,
	type Character,
	formatVersion,
	type Location,
	projectFiles,
} from '@novelive/format/model'
import { activeAssetPath, contentRefForBytes } from '../assets'
import { type GlossaryEntry, readScopedBible } from '../bible'
import {
	type AssetRecord,
	commitDomainWrite,
	type DomainProject,
} from '../project'

const CARRIED_KINDS = new Set([
	'character',
	'expression',
	'location',
	'variant',
])

type WorkRef = { workId: string; volumeId: string }

/** 同系列里排在这部作品前面的作品，按阅读顺序。 */
async function earlierWorks(project: DomainProject, { workId }: WorkRef) {
	const earlier: WorkRef[] = []
	const { volumeIds } = await project.read(projectFiles.series)
	for (const volumeId of volumeIds) {
		const { workIds } = await project.read(projectFiles.volume(volumeId))
		for (const id of workIds) {
			if (id === workId) return earlier
			earlier.push({ workId: id, volumeId })
		}
	}
	return []
}

/** 前几卷的剧情摘要。新一卷的资料员和编剧靠它知道之前发生过什么。 */
export async function earlierDigests(project: DomainProject, ref: WorkRef) {
	const volumes = new Set(
		(await earlierWorks(project, ref)).map((w) => w.volumeId),
	)
	volumes.delete(ref.volumeId)
	const lines: string[] = []
	for (const volumeId of volumes) {
		const summary = (
			await project.readOptional(projectFiles.digest(volumeId))
		)?.summary.trim()
		if (summary) lines.push(`- ${summary}`)
	}
	return lines.join('\n')
}

// 章节编号只在原来那部作品里有意义，带过来会让条目在新作里永远「还没登场」。
function carriedCharacter({
	firstSeenChapter: _first,
	revealedChapter: _revealed,
	knows: _knows,
	changes: _changes,
	evidence: _evidence,
	voice,
	costumes,
	...rest
}: Character): Character {
	return {
		...rest,
		...(voice?.notes ? { voice: { samples: [], notes: voice.notes } } : {}),
		...(costumes
			? { costumes: costumes.map(({ fromChapter: _from, ...c }) => c) }
			: {}),
	}
}

function carriedLocation({
	firstSeenChapter: _first,
	revealedChapter: _revealed,
	changes: _changes,
	...rest
}: Location): Location {
	return rest
}

/**
 * 续作开始整理设定前，把前面各卷的人物、地点、译名、关系、画风和正在用的
 * 立绘、背景带进来。之后两边各改各的。已经有设定的作品不再带。
 */
export async function carryEarlierVolumes(
	project: DomainProject,
	ref: WorkRef,
	signal?: AbortSignal,
): Promise<boolean> {
	const scope = { level: 'work', ...ref } as const
	const own = await readScopedBible(project, scope)
	if (own.character.length || own.location.length) return false
	const earlier = await earlierWorks(project, ref)
	if (!earlier.length) return false

	const characters = new Map<string, Character>()
	const locations = new Map<string, Location>()
	const relations = new Map(own.relation.map((r) => [r.id, r]))
	const glossary = new Map<string, GlossaryEntry>()
	const assets = new Map<string, AssetRecord>()
	const aliases = new Map<string, AssetRegistry['entries'][number]>()
	let style = own.style
	for (const work of earlier) {
		const from = { level: 'work', ...work } as const
		const bible = await readScopedBible(project, from)
		for (const c of bible.character) characters.set(c.id, carriedCharacter(c))
		for (const l of bible.location) locations.set(l.id, carriedLocation(l))
		for (const { changes: _changes, ...r } of bible.relation)
			relations.set(r.id, r)
		for (const g of bible.glossary) glossary.set(g.id, g)
		if (!own.style.length && bible.style.length) style = bible.style
		for (const entry of (
			await project.readOptional(projectFiles.assetRegistry(from))
		)?.entries ?? [])
			aliases.set(entry.id, entry)
		for (const asset of project.store.listAssets(work.workId))
			if (
				asset.status === 'drawn' &&
				asset.currentContent &&
				CARRIED_KINDS.has(asset.kind)
			)
				assets.set(asset.assetId, asset)
	}
	for (const g of own.glossary) glossary.set(g.id, g)
	if (!characters.size && !assets.size) return false

	const files = new Map<string, string | Uint8Array>()
	const put = (file: { path: string }, entries: readonly unknown[]) => {
		if (entries.length)
			files.set(
				file.path,
				`${JSON.stringify({ formatVersion, entries }, null, '\t')}\n`,
			)
	}
	for (const c of characters.values())
		put(projectFiles.character(scope, c.id), [c])
	for (const l of locations.values())
		put(projectFiles.location(scope, l.id), [l])
	put(projectFiles.relations(scope), [...relations.values()])
	put(projectFiles.glossary(scope), [...glossary.values()])
	put(projectFiles.style(scope), style)

	const registry = new Map(
		(
			(await project.readOptional(projectFiles.assetRegistry(scope)))
				?.entries ?? []
		).map((entry) => [entry.id, entry]),
	)
	const rows: Parameters<DomainProject['store']['upsertAsset']>[0][] = []
	for (const asset of assets.values()) {
		const { assetId, kind, currentContent } = asset
		if (!currentContent || project.store.getAsset(ref.workId, assetId)) continue
		signal?.throwIfAborted()
		const bytes = await project.readFile(currentContent.path)
		const filePath = activeAssetPath(ref.volumeId, ref.workId, assetId)
		files.set(filePath, bytes)
		const known = aliases.get(assetId)
		registry.set(assetId, {
			id: assetId,
			type: kind as AssetRegistry['entries'][number]['type'],
			aliases: known?.aliases ?? [],
			...(known?.depicts ? { depicts: known.depicts } : {}),
			path: filePath,
			status: 'drawn',
		})
		const { characterId, outfitId, locationId, name, description } =
			asset.metadata
		rows.push({
			workId: ref.workId,
			assetId,
			kind,
			scopeLevel: 'work',
			scopeId: ref.workId,
			baseAssetId: asset.baseAssetId ?? undefined,
			filePath,
			status: 'drawn',
			currentContent: contentRefForBytes(filePath, bytes),
			depicts: asset.depicts ?? undefined,
			// 首章造型只认本卷要用到的人，带来的其余立绘不进那一步。
			metadata: {
				...(characterId ? { characterId } : {}),
				...(outfitId ? { outfitId } : {}),
				...(locationId ? { locationId } : {}),
				...(name ? { name } : {}),
				...(description ? { description } : {}),
				initialVisual: false,
			},
		})
	}
	put(projectFiles.assetRegistry(scope), [...registry.values()])
	await commitDomainWrite(project, {
		files,
		record() {
			signal?.throwIfAborted()
			for (const row of rows) project.store.upsertAsset(row)
			project.store.bumpWorkRevision(ref.workId)
		},
	})
	return true
}
