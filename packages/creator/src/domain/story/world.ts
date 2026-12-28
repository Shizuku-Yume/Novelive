import type { ChapterRef } from '@novelive/format/model'
import type { ScriptLine, TextLine } from '@novelive/format/script'
import { type ResolvedBible, resolveInheritedBible } from '../bible'
import type { DomainProject } from '../project'
import { readChapterScripts } from '../script'

export interface SpokenLine {
	id: string
	speaker?: string
	/** 这句台词显示的名字：化名、身份未揭晓时的称呼，或路人。 */
	alias?: string
	narration: boolean
	/** 心声：只有说话人自己知道。 */
	inner: boolean
	text: string
}

export interface World {
	title: string
	bible: ResolvedBible
	/** 已发布章节按场次排列的台词与旁白。 */
	scenes: {
		chapterId: string
		sceneId: string
		title: string
		lines: SpokenLine[]
		/** 开场时台上的样子：背景和先登场的人。 */
		opening: { background?: string; sprites: string[] }
	}[]
}

function spoken({ id, kind, speaker, alias, content }: TextLine): SpokenLine {
	return {
		id: id ?? '',
		...(speaker ? { speaker } : {}),
		...(alias ? { alias } : {}),
		narration: kind === 'narration' || kind === 'caption',
		inner: kind === 'inner',
		text: content
			.map((node) => (node.type === 'text' ? node.text : ''))
			.join('')
			.trim(),
	}
}

/** 一场戏开场时台上的样子；`before` 是上一场留下的背景，`after` 留给下一场。 */
function openingLook(lines: readonly ScriptLine[], before?: string) {
	const sprites = new Map<string, string>()
	let background = before
	let after = before
	let spoken = 0
	for (const line of lines) {
		if (line.type === 'text') spoken++
		if (line.type !== 'action') continue
		const asset = String(line.args.asset ?? '')
		if (line.name === 'bg') {
			after = asset
			if (!spoken) background = asset
		}
		// 头几句里登场的人都算开场。
		if (line.name === 'show' && spoken < 10)
			sprites.set(asset.split('/')[0], asset)
	}
	return {
		opening: {
			...(background ? { background } : {}),
			sprites: [...sprites.values()].slice(0, 3),
		},
		after,
	}
}

/** 把一部作品的设定、剧情和已发布的台词整理成可以拿来互动的世界。 */
export async function readWorld(
	project: DomainProject,
	ref: Omit<ChapterRef, 'chapterId'>,
): Promise<World> {
	const bible = await resolveInheritedBible(project, { level: 'work', ...ref })
	const chapters = project.store
		.listChapters(ref.workId)
		.filter((chapter) => chapter.published)
	const scenes = (
		await Promise.all(
			chapters.map(async ({ chapterId, volumeId }) => {
				const script = await readChapterScripts(project, {
					workId: ref.workId,
					volumeId,
					chapterId,
				})
				let background: string | undefined
				const opened = (lines: readonly ScriptLine[]) => {
					const look = openingLook(lines, background)
					background = look.after
					return look.opening
				}
				return script.scenes.flatMap((scene) =>
					scene.parsed.map((parsed) => ({
						chapterId,
						sceneId: scene.sceneId,
						title: parsed.title,
						opening: opened(parsed.lines),
						lines: parsed.lines
							.filter((line): line is TextLine => line.type === 'text')
							.map(spoken)
							.filter((line) => line.text),
					})),
				)
			}),
		)
	).flat()
	return {
		title: project.store.getWork(ref.workId)?.title ?? '',
		bible,
		scenes,
	}
}

/** 每个人在已发布剧本里有几句台词。 */
export function lineCounts(world: World) {
	const counts = new Map<string, number>()
	for (const { lines } of world.scenes)
		for (const { speaker, narration } of lines)
			if (speaker && !narration)
				counts.set(speaker, (counts.get(speaker) ?? 0) + 1)
	return counts
}
