import type { ChapterRef } from '@novelive/format/model'
import {
	castAfter,
	type Scene,
	type ScriptLine,
	speakersOnStage,
} from '@novelive/format/script'
import { resolveInheritedAssetRegistry } from '../../../domain/assets'
import { resolveInheritedBible } from '../../../domain/bible'
import type { DomainProject } from '../../../domain/project'
import { readChapterScripts } from '../../../domain/script'

const advice = {
	flat: '台词不少，却始终是常态。情绪有起伏就补上表情；确实平淡可以不改。',
	unseen:
		'有好几句台词，却没有上台。给他登记立绘并 show 出来；只闻其声的不用改。',
	away: '说话时不在台上（换地点会清场，之后要重新 show）。在他开口前 show 出来；只闻其声的不用改。',
	idle: '从上一场留在台上，没有台词也没有动作。剧情里已经离开的，在开头补一条 hide；还在场就不用改。',
	reverted:
		'一开场又换回了先前的衣服，可上一场结尾已经换掉了。剧情里没有换回去的话，这一场接着穿上一场的造型。',
	mute: '站在台上却一句没说。对照剧本：他此刻已经死了、走了或只是被提到，就不要上台，让在场说话的人上，没有合适的人就只留背景；真的在场就不用改。',
}
type Doubt = keyof typeof advice

const speakersOf = ({ lines }: Scene) =>
	lines.flatMap((line) => (line.type === 'text' ? (line.speaker ?? []) : []))

/** 看一眼排完的这一场：谁忘了退场、谁没表情、谁在说话却不在台上。只提醒，不拦。 */
export function stagingDoubts(
	scene: Scene,
	castAtEnd: ReadonlySet<string>,
	/** 本章开过口的人；知道时，全章没台词却上台的人也算可疑。 */
	heard?: ReadonlySet<string>,
	/** 每句台词出现时说话人在不在台上。 */
	present?: ReadonlyMap<ScriptLine, boolean>,
	verifiedCast = false,
): { doubt: Doubt; id: string; at?: string }[] {
	const spoken = new Map<string, number>()
	for (const id of speakersOf(scene)) spoken.set(id, (spoken.get(id) ?? 0) + 1)
	const directed = new Set<string>()
	const expressive = new Set<string>()
	for (const line of scene.lines) {
		if (
			line.type !== 'action' ||
			!['show', 'face', 'costume'].includes(line.name)
		)
			continue
		const [character, , expression] = String(line.args.asset).split('/')
		directed.add(character)
		if (expression && expression !== 'neutral') expressive.add(character)
	}
	const onStage = new Set([...directed, ...castAtEnd])
	const away = Map.groupBy(
		scene.lines.flatMap((line) =>
			line.type === 'text' &&
			line.speaker &&
			onStage.has(line.speaker) &&
			present?.get(line) === false
				? [{ id: line.speaker, line: line.id }]
				: [],
		),
		({ id }) => id,
	)
	const offStage = [...spoken].filter(([id]) => !onStage.has(id))
	return [
		...[...spoken].flatMap(([id, count]) =>
			count - (away.get(id)?.length ?? 0) >= 6 &&
			onStage.has(id) &&
			!expressive.has(id)
				? { doubt: 'flat' as const, id }
				: [],
		),
		...(verifiedCast ? [] : [...away]).flatMap(([id, lines]) =>
			lines.length >= 3
				? {
						doubt: 'away' as const,
						id,
						at: `从 #${lines[0].line} 起有 ${lines.length} 句`,
					}
				: [],
		),
		...(verifiedCast ? [] : offStage).flatMap(([id, count]) =>
			count >= 4 ? { doubt: 'unseen' as const, id } : [],
		),
		...[...onStage].flatMap((id) => {
			if (spoken.has(id)) return []
			if (offStage.length || (heard && !heard.has(id)))
				return { doubt: 'mute' as const, id }
			return directed.has(id) ? [] : { doubt: 'idle' as const, id }
		}),
	]
}

/** 换过装的人在后面某场一开场又穿回旧衣服，多半是照默认造型写的。 */
export function revertedOutfits(scenes: readonly Scene[]) {
	const worn = new Map<string, string[]>()
	return scenes.flatMap((scene) => {
		const seen = new Set<string>()
		return scene.lines.flatMap((line) => {
			if (
				line.type !== 'action' ||
				(line.name !== 'show' && line.name !== 'face')
			)
				return []
			const [id, outfit] = String(line.args.asset).split('/')
			const before = worn.get(id) ?? []
			const opening = !seen.has(id)
			seen.add(id)
			if (!outfit || before.at(-1) === outfit) return []
			worn.set(id, [...before, outfit])
			return opening && before.includes(outfit)
				? [{ doubt: 'reverted' as const, id, title: scene.title }]
				: []
		})
	})
}

const nameIn = (
	id: string,
	characters: readonly { id: string; name: string }[],
	scenes: readonly Scene[],
) =>
	characters.find((c) => c.id === id)?.name ??
	scenes
		.flatMap((scene) => scene.lines)
		.flatMap((line) =>
			line.type === 'text' && line.speaker === id ? (line.alias ?? []) : [],
		)[0] ??
	id

export const stagingAdvice = (
	doubts: ReturnType<typeof stagingDoubts>,
	characters: readonly { id: string; name: string }[],
	scene: Scene,
) =>
	doubts.map(
		({ doubt, id, at = '' }) =>
			`${nameIn(id, characters, [scene])} 在本场${at}${advice[doubt]}`,
	)

/** 整章排完后汇总可疑处，同一个人的几场并成一条；没有就不用再看。 */
export async function chapterStagingReview(
	project: DomainProject,
	ref: ChapterRef,
	verifiedCast = false,
) {
	const scope = {
		level: 'work',
		volumeId: ref.volumeId,
		workId: ref.workId,
	} as const
	const [bible, { registry }, { scenes: stored }] = await Promise.all([
		resolveInheritedBible(project, scope),
		resolveInheritedAssetRegistry(project, scope),
		readChapterScripts(project, ref),
	])
	const scenes = stored.flatMap((s) => s.parsed)
	const assets = [
		...registry.entries,
		...project.store.listAssets(ref.workId).flatMap(({ assetId: id, kind }) =>
			registry.entries.some((e) => e.id === id) ||
			(kind !== 'character' && kind !== 'expression' && kind !== 'location')
				? []
				: {
						id,
						type: kind,
						path: id,
						status: 'pending' as const,
						aliases: [],
					},
		),
	]
	const heard = new Set(scenes.flatMap(speakersOf))
	const reverted = revertedOutfits(scenes)
	const present = speakersOnStage(scenes, assets)
	const found: { doubt: Doubt; id: string; title: string }[] = scenes.flatMap(
		(scene, i) =>
			stagingDoubts(
				scene,
				castAfter(scenes.slice(0, i + 1), assets),
				heard,
				present,
				verifiedCast,
			).map((d) => ({ ...d, title: scene.title })),
	)
	found.push(...reverted)
	return [
		...Map.groupBy(found, ({ doubt, id }) => `${doubt} ${id}`).values(),
	].map((same) => {
		const [{ doubt, id }] = same
		return `- ${nameIn(id, bible.character, scenes)}：在${same.map(({ title }) => `「${title}」`).join('')}${advice[doubt]}`
	})
}
