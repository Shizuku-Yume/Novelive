import type { ChapterRef, Character } from '@novelive/format/model'
import { projectFiles } from '@novelive/format/model'
import type { ScriptLine, TextLine } from '@novelive/format/script'
import { type ResolvedBible, resolveInheritedBible } from '../bible'
import type { DomainProject } from '../project'
import { readChapterScripts } from '../script'

/** 世界书的一条：提到 `keys` 里任何一个词时才给模型看；没有触发词的常驻。 */
export interface WorldEntry {
	id: string
	name: string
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
	scenes,
}: Omit<World, 'title' | 'entries'>): WorldEntry[] {
	const people = new Map(bible.character.map((c) => [c.id, c]))
	const called = Map.groupBy(
		scenes
			.flatMap((scene) => scene.lines)
			.filter((line) => /\p{L}/u.test(line.alias ?? '')),
		(line) => line.speaker,
	)
	const callings = (c: Character) => [
		...new Set([
			...named(c),
			...(called.get(c.id) ?? []).flatMap((line) => line.alias ?? []),
		]),
	]
	const relations = (id: string) =>
		bible.relation
			.filter((r) => r.from === id || r.to === id)
			.map((r) =>
				join(
					[
						[people.get(r.from)?.name, people.get(r.to)?.name]
							.filter(Boolean)
							.join(' → '),
						r.description,
					],
					'：',
				),
			)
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
						id: `event:${row.id}`,
						name: row.event.slice(0, 24),
						keys,
						content: join([row.storyTime, row.event], '：'),
					},
				]
			: []
	})
	return [
		...(overview
			? [{ id: 'overview', name: '剧情概要', keys: [], content: overview }]
			: []),
		...bible.character.map((c) => ({
			id: `character:${c.id}`,
			name: c.name,
			keys: callings(c),
			content: join([c.name, characterText(c), ...relations(c.id)]),
		})),
		...bible.location.map((l) => ({
			id: `location:${l.id}`,
			name: l.name,
			keys: named(l),
			content: join([l.name, l.description], '：'),
		})),
		...bible.glossary.map((g) => ({
			id: `term:${g.id}`,
			name: g.written,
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
		entries: worldEntries({ bible, overview, scenes }),
		scenes,
	}
}

/** 酒馆的 World Info 文件。 */
export function worldInfo(entries: readonly WorldEntry[]) {
	return {
		entries: Object.fromEntries(
			entries.map((entry, uid) => [
				uid,
				{
					uid,
					key: entry.keys,
					keysecondary: [],
					comment: entry.name,
					content: entry.content,
					constant: entry.keys.length === 0,
					vectorized: false,
					selective: false,
					selectiveLogic: 0,
					addMemo: true,
					order: 100,
					position: 0,
					disable: false,
					excludeRecursion: false,
					preventRecursion: false,
					delayUntilRecursion: false,
					probability: 100,
					useProbability: true,
					depth: 4,
					group: '',
					groupOverride: false,
					groupWeight: 100,
					scanDepth: null,
					caseSensitive: null,
					// 中文没有词界，整词匹配会漏。
					matchWholeWords: false,
					useGroupScoring: null,
					automationId: '',
					role: null,
					sticky: 0,
					cooldown: 0,
					delay: 0,
					displayIndex: uid,
				},
			]),
		),
	}
}
