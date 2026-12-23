import type { ChapterRef, Character } from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import type { ScriptLine, TextLine } from '@novelive/format/script'
import { type ResolvedBible, resolveInheritedBible } from '../bible'
import type { DomainProject } from '../project'
import { readChapterScripts } from '../script'

/** 地点、术语或往事：提到 `keys` 里任何一个词时才给模型看；没有触发词的一直给。 */
interface WorldEntry {
	keys: string[]
	content: string
}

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
	overview: string
	entries: WorldEntry[]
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

const join = (parts: (string | undefined)[], by = '\n') =>
	parts
		.map((part) => part?.trim())
		.filter(Boolean)
		.join(by)

const named = (entry: {
	name: string
	originalName?: string
	aliases?: readonly string[]
}) => [
	...new Set(
		[entry.name, entry.originalName, ...(entry.aliases ?? [])].flatMap(
			(name) => name?.trim() || [],
		),
	),
]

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

export function characterText(character: Character) {
	return join([
		character.identity,
		character.personality,
		character.speech,
		character.appearance?.description,
		character.voice?.notes,
	])
}

function worldEntries({
	bible,
	overview,
}: Pick<World, 'bible' | 'overview'>): WorldEntry[] {
	// 事件按出现的人名、地名触发；谁都没提到的事件不收，免得永远用不上。
	const places = [...bible.character, ...bible.location]
	const events = bible.timeline.flatMap((row) => {
		const keys = [
			...new Set(
				places.flatMap((entry) =>
					named(entry).some((name) => row.event.includes(name))
						? named(entry)
						: [],
				),
			),
		]
		return keys.length
			? [
					{
						keys,
						content: join([row.storyTime, row.event], '：'),
					},
				]
			: []
	})
	return [
		...(overview ? [{ keys: [], content: overview }] : []),
		...bible.location.map((l) => ({
			keys: named(l),
			content: join([l.name, l.description], '：'),
		})),
		...bible.glossary.map((g) => ({
			keys: [...new Set([g.written, g.original].filter((x) => x.trim()))],
			content: join([g.written, g.note ?? g.category], '：'),
		})),
		...events,
	].filter((entry) => entry.content)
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
	const [bible, skeleton] = await Promise.all([
		resolveInheritedBible(project, { level: 'work', ...ref }),
		project.readOptional(projectFiles.skeleton(ref.volumeId)),
	])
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
	const overview = skeleton?.overview.trim() ?? ''
	return {
		title: project.store.getWork(ref.workId)?.title ?? '',
		bible,
		overview,
		entries: worldEntries({ bible, overview }),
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

const EXAMPLES = 6

const quote = (text: string) =>
	/^[「『“"‘(（]/u.test(text) ? text : `「${text}」`

const isLine = (line: SpokenLine, id: string) =>
	!line.narration && line.speaker === id

/** 剧本里别人说一句、他接一句的真实对话，均匀取几组。 */
export function examples(world: World, id: string, name: string) {
	const found: string[] = []
	for (const { lines } of world.scenes)
		for (let i = 1; i < lines.length; i++) {
			const before = lines[i - 1]
			if (!isLine(lines[i], id) || before.narration || before.speaker === id)
				continue
			const replies: string[] = []
			while (i < lines.length && isLine(lines[i], id))
				replies.push(quote(lines[i++].text))
			found.push(`对方: ${quote(before.text)}\n${name}: ${replies.join('\n')}`)
		}
	const step = Math.max(1, found.length / EXAMPLES)
	return Array.from(
		{ length: Math.min(EXAMPLES, found.length) },
		(_, i) => found[Math.floor(i * step)],
	).join('\n')
}
