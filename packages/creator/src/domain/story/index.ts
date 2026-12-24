import type { StoryAnchor, StoryRole, StoryWorld } from '../../contract/story'
import { resolveInheritedAssetRegistry } from '../assets'
import type { DomainProject } from '../project'
import { earlierDigests } from '../series'
import { guestFaces } from './faces'
import type { StoryCast, StoryVocabulary } from './parse'
import { callings } from './prompt'
import type { StoryExtras } from './shelf'
import { lineCounts, readWorld, type World } from './world'

export { guestFaces } from './faces'
export {
	introduce,
	parseStoryLine,
	recall,
	type StoryVocabulary,
} from './parse'
export {
	type PictureBrief,
	parsePicture,
	personPrompt,
	picturePrompt,
	placePrompt,
} from './picture'
export {
	hooksPrompt,
	type StoryHooks,
	storyMessages,
	turnPrompt,
	viewPrompt,
} from './prompt'
export { listRuns, readRun, removeRun, saveRun } from './runs'
export { type StoryExtras, StoryShelf } from './shelf'

type StoryAsset = Omit<StoryWorld['assets'][number], 'path'> & {
	filePath: string
	description: string
}

export interface StorySource {
	world: World
	/** 同系列前几卷的剧情，每卷一行；第一卷为空。 */
	earlier: string
	assets: StoryAsset[]
}

const portraits = new Set(['character', 'expression'])

/** 已发布的剧本、设定和能上台的素材。 */
export async function readStory(
	project: DomainProject,
	ref: { workId: string; volumeId: string },
): Promise<StorySource> {
	const [world, { registry }, earlier] = await Promise.all([
		readWorld(project, ref),
		resolveInheritedAssetRegistry(project, { level: 'work', ...ref }),
		earlierDigests(project, ref),
	])
	const statures = new Map(world.bible.character.map((c) => [c.id, c.stature]))
	const about = new Map(
		project.store
			.listAssets(ref.workId)
			.map((a) => [
				a.assetId,
				String(a.metadata.description ?? a.metadata.name ?? ''),
			]),
	)
	const assets = registry.entries.flatMap((entry) => {
		const kind = entry.type as StoryAsset['kind'] | 'style'
		if (entry.status === 'pending' || kind === 'style') return []
		const stature = portraits.has(kind)
			? statures.get(entry.id.split('/')[0])
			: undefined
		return [
			{
				id: entry.id,
				kind,
				filePath: entry.path,
				description: about.get(entry.id) ?? '',
				...(stature ? { stature } : {}),
			},
		]
	})
	return { world, earlier, assets }
}

export function describeStory(
	{ world }: StorySource,
	chapterTitle: (chapterId: string) => string,
	hooks: ReadonlyMap<string, { hook: string; heat: number }>,
): Omit<StoryWorld, 'assets'> {
	const counts = lineCounts(world)
	const chapters = Map.groupBy(world.scenes, (s) => s.chapterId)
	// 主角是一路都在的人，不一定是话最多的人。
	const scenesOf = (id: string) =>
		world.scenes.filter((s) => s.lines.some((l) => l.speaker === id)).length
	return {
		title: world.title,
		roles: world.bible.character
			.filter((c) => counts.get(c.id))
			.map((c) => ({
				characterId: c.id,
				name: c.name,
				...(c.identity ? { identity: c.identity } : {}),
				lineCount: counts.get(c.id) ?? 0,
			}))
			.sort(
				(a, b) =>
					scenesOf(b.characterId) - scenesOf(a.characterId) ||
					b.lineCount - a.lineCount,
			),
		chapters: [...chapters].map(([chapterId, scenes]) => ({
			chapterId,
			title: chapterTitle(chapterId),
			scenes: scenes.map((s) => {
				const cast: Record<string, number> = {}
				for (const l of s.lines)
					if (l.speaker && !l.narration && !l.inner)
						cast[l.speaker] = (cast[l.speaker] ?? 0) + 1
				return {
					sceneId: s.sceneId,
					title: s.title,
					...s.opening,
					cast,
					...hooks.get(s.sceneId),
				}
			}),
		})),
		places: world.bible.location.map((l) => ({
			name: l.name,
			about: l.description ?? '',
		})),
	}
}

/** 岔开以后模型能用的人物、背景和插画。 */
export function vocabularyOf(
	{ world, assets }: StorySource,
	role: StoryRole,
	anchor: StoryAnchor,
	extras: StoryExtras,
): StoryVocabulary {
	const alias = callings(world, anchor)
	const looks = Map.groupBy(
		assets.filter((a) => portraits.has(a.kind)),
		(a) => a.id.split('/')[0],
	)
	const known = new Map(world.bible.character.map((c) => [c.id, c]))
	const { people, places } = extras
	const ids = new Set([
		...known.keys(),
		...looks.keys(),
		...alias.keys(),
		...Object.keys(people),
	])
	const cast: StoryCast[] = [...ids].map((id) => {
		const calling = alias.get(id)
		return {
			id,
			name: known.get(id)?.name ?? calling ?? people[id]?.name ?? id,
			...(calling ? { alias: calling } : {}),
			aliases: [
				...(known.get(id)?.aliases ?? []),
				...(calling ? [calling] : []),
			],
			faces: [
				...new Set([
					...(looks.get(id) ?? []).map((a) => a.id.split('/').at(-1) ?? ''),
					...(id in people ? ['neutral', ...Object.keys(guestFaces)] : []),
				]),
			],
			portrait: looks.has(id) || id in people,
		}
	})
	return {
		me: { id: role.characterId, name: role.name },
		cast,
		backgrounds: new Set([
			...assets
				.filter((a) => a.kind === 'location' || a.kind === 'variant')
				.map((a) => a.id),
			...Object.keys(places),
		]),
		cgs: new Set(assets.filter((a) => a.kind === 'cg').map((a) => a.id)),
	}
}
