import type { StoryAnchor, StoryRole, StoryWorld } from '../../contract/story'
import { resolveInheritedAssetRegistry } from '../assets'
import type { DomainProject } from '../project'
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
export { dueActors, perspective, replayPrefix } from './perspective'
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
	sceneCast,
	sourceLines,
	storyMessages,
	turnPrompt,
	viewPrompt,
} from './prompt'
export { checkedStream, checkText, type StoryAsk } from './review'
export { listRuns, readRun, removeRun, saveRun } from './runs'
export { type StoryExtras, StoryShelf } from './shelf'
export { performTurn } from './turn'

type StoryAsset = Omit<StoryWorld['assets'][number], 'path'> & {
	filePath: string
	description: string
}

export interface StorySource {
	world: World
	assets: StoryAsset[]
}

const portraits = new Set(['character', 'expression'])

/** 已发布的剧本、设定和能上台的素材。 */
export async function readStory(
	project: DomainProject,
	ref: { workId: string; volumeId: string },
): Promise<StorySource> {
	const [world, { registry }] = await Promise.all([
		readWorld(project, ref),
		resolveInheritedAssetRegistry(project, { level: 'work', ...ref }),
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
	return { world, assets }
}

/** Keep anonymous display numbers aligned with the role picker, including ties. */
function rankedCast(world: World) {
	const counts = lineCounts(world)
	const appearances = new Map<string, number>()
	for (const scene of world.scenes) {
		const cast = new Set(
			scene.lines.flatMap((l) => (l.speaker ? [l.speaker] : [])),
		)
		for (const id of cast) appearances.set(id, (appearances.get(id) ?? 0) + 1)
	}
	return world.bible.character
		.filter((c) => counts.has(c.id))
		.map((c) => ({
			characterId: c.id,
			name: c.name,
			aliases: c.aliases,
			lineCount: counts.get(c.id) ?? 0,
		}))
		.sort(
			(a, b) =>
				(appearances.get(b.characterId) ?? 0) -
					(appearances.get(a.characterId) ?? 0) || b.lineCount - a.lineCount,
		)
}

/** 开局还没有玩家和存档，只需要与选角页一致的匿名名牌。 */
export function openingCast(world: World): StoryCast[] {
	return rankedCast(world).map(({ characterId, name, aliases }, index) => ({
		id: characterId,
		name,
		aliases,
		alias: `来客${index + 1}`,
		faces: [],
		portrait: false,
	}))
}

export function describeStory(
	{ world }: StorySource,
	chapterTitle: (chapterId: string) => string,
	hooks: ReadonlyMap<string, { hook: string; heat: number }>,
): Omit<StoryWorld, 'assets'> {
	const chapters = Map.groupBy(world.scenes, (s) => s.chapterId)
	return {
		title: world.title,
		roles: rankedCast(world),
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
		...rankedCast(world).map((c) => c.characterId),
		...known.keys(),
		...looks.keys(),
		...alias.keys(),
		...Object.keys(people),
	])
	const handles = new Map<string, string>()
	for (const a of assets)
		if (['location', 'variant', 'cg'].includes(a.kind))
			handles.set(`${a.kind === 'cg' ? 'C' : 'B'}${handles.size + 1}`, a.id)
	for (const id of Object.keys(places)) handles.set(`B${handles.size + 1}`, id)
	const cast: StoryCast[] = [...ids].map((id, index) => {
		const card = known.get(id)
		const label = alias.get(id)
		const calling =
			label && !label.includes(card?.name ?? id) && !/^P?\d+$/i.test(label)
				? label
				: (!card && people[id]?.name) || `来客${index + 1}`
		return {
			id,
			handle: `P${index + 1}`,
			name: card?.name ?? calling,
			alias: calling,
			aliases: [...(card?.aliases ?? []), calling],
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
		handles,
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
