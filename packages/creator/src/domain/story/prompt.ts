import type {
	StoryAnchor,
	StoryBeat,
	StoryNow,
	StoryRole,
} from '../../contract/story'
import type { StoryVocabulary } from './parse'
import { characterText, examples, type SpokenLine, type World } from './world'

type Scene = World['scenes'][number]
export type StoryHooks = ReadonlyMap<string, { hook: string }>

const clip = (text: string, size: number) =>
	text.length > size ? text.slice(-size) : text

/** 剧本里这句话显示谁的名字。 */
const labelOf = (world: World, line: SpokenLine) =>
	line.alias ??
	world.bible.character.find((c) => c.id === line.speaker)?.name ??
	line.speaker ??
	'旁白'

const transcript = (world: World, lines: readonly SpokenLine[]) =>
	lines
		.map((line) =>
			line.narration
				? `旁白：${line.text}`
				: `${labelOf(world, line)}${line.inner ? '（心声）' : ''}：${line.text}`,
		)
		.join('\n')

function locate(world: World, anchor: StoryAnchor) {
	const index = world.scenes.findIndex((s) => s.sceneId === anchor.sceneId)
	const scene = world.scenes[index]
	if (!scene) return
	const line = anchor.lineId
		? scene.lines.findIndex((l) => l.id === anchor.lineId)
		: scene.lines.length
	return { index, scene, line: line < 0 ? scene.lines.length : line }
}

/** 岔开时大家怎么称呼每个人：还没报过姓名的只有外号。 */
export function callings(world: World, anchor: StoryAnchor) {
	const at = locate(world, anchor)
	const called = new Map<string, string>()
	if (!at) return called
	const { index, scene, line } = at
	const learn = (lines: readonly SpokenLine[], again: boolean) => {
		for (const l of lines)
			if (l.speaker && !l.narration && (again || !called.has(l.speaker)))
				called.set(l.speaker, labelOf(world, l))
	}
	for (const s of world.scenes.slice(0, index)) learn(s.lines, true)
	learn(scene.lines.slice(0, line), true)
	// 还没开口的人，看他第一次出声时剧本怎么称呼。
	learn(scene.lines.slice(line), false)
	for (const s of world.scenes.slice(index + 1)) learn(s.lines, false)
	return called
}

/** 同一场戏换成玩家的眼睛看：旁白改第一人称，别人的心思只剩看得见的样子。 */
export function viewPrompt(
	world: World,
	scene: Scene,
	role: StoryRole,
	language: string,
) {
	const me = world.bible.character.find((c) => c.id === role.characterId)
	const rows = scene.lines
		.filter((line) => !line.inner || line.speaker === role.characterId)
		.map(
			(line) =>
				`${line.id}|${line.narration ? '旁白' : labelOf(world, line)}|${line.text}`,
		)
	return `下面是视觉小说的一场戏，每行是「编号|说话人|内容」。玩家扮演「${role.name}」${me ? '' : `（${role.about || '原作里没有的人'}；此刻就在一旁）`}。把旁白改写成${role.name}的第一人称：
- 剧本里不管用名字还是用“女人”“少女”“他”指代${role.name}，一律改成“我”。描写我长相的句子改成我此刻的动作或我打量别人的样子，我不会看见自己的脸。
- 原文如果跟着别人的视线走，就掉转过来，从我这边看他。例：扮演店主时，「客人紧张地盯着店主，觉得他很可怕」→「客人盯着我看，肩膀绷得很紧」。
- 我自己的动作、感受和想法写成“我”；原文没写我的想法时，可以按性格补半句，不加新情节。
- 别人的想法我不知道，改成我看得见、听得见的神态动作。我不可能知道的说明删到只剩眼前的画面。
- 还没报过姓名的人，用剧本里的称呼。文字干净，长短和原文差不多，用${language}写。
只改旁白，台词不动。按「编号|新旁白」逐行输出全部旁白，不要漏，不要输出别的。
${me?.personality ? `\n${role.name}：${me.personality}\n` : ''}
${rows.join('\n')}`
}

/** 每场一句“眼下的麻烦”和张力，给挑开局用。 */
export const hooksPrompt = (
	world: World,
	scenes: readonly Scene[],
	language: string,
) => `下面是一章视觉小说剧本，按场次编号。为每一场写一句开局提示：此刻正在发生什么、有什么麻烦等人处理。16–32 字，现在进行时，不剧透结果，不写“你”，不评价，用${language}写。再给 1–5 的张力分。
只输出 JSON 数组，每项 {"scene":"场次编号","hook":"…","heat":3}。

${scenes
	.map((s) => `## ${s.sceneId}\n${transcript(world, s.lines).slice(0, 1500)}`)
	.join('\n\n')}`

/** 连着几轮都在和谁打交道。追打、对峙拖久了就没意思，得有个结果。 */
function entangled(beats: readonly StoryBeat[]) {
	let turns = 0
	let names: Set<string> | undefined
	let voices = new Set<string>()
	for (const beat of beats.toReversed()) {
		if (!beat.me) {
			if (beat.name) voices.add(beat.name)
			continue
		}
		// 刚说完的这句还没有人回应。
		if (!turns && !names && !voices.size) continue
		const still = names
			? new Set([...names].filter((name) => voices.has(name)))
			: voices
		if (!still.size) break
		names = still
		turns++
		voices = new Set()
	}
	return { turns, names: [...(names ?? [])] }
}

/** 岔开以来的对话：玩家说的和别人演的轮流来，最后附上眼下的舞台与记事。 */
export function storyMessages(
	role: StoryRole,
	beats: readonly StoryBeat[],
	{ where, self, cast, background, facts, items, people }: StoryNow,
	opening?: string,
) {
	const messages: { role: 'user' | 'assistant'; content: string }[] = []
	for (const beat of beats) {
		const speaker = beat.me ? 'user' : 'assistant'
		const line = beat.me ? beat.text : `${beat.name ?? '旁白'}：${beat.text}`
		const last = messages.at(-1)
		if (last?.role === speaker) last.content += `\n${line}`
		else messages.push({ role: speaker, content: line })
	}
	const turn = opening
		? `（翻到下一章「${opening}」。上一段到此为止，跳过中间的时间，直接从这一章开场的时候和地方写起：换到对应的背景，不该在场的人都离开，先用一两句交代过了多久、我现在在哪、正要做什么，再让这一章的事找上门来。之前做过的都算数。）`
		: `（${role.name}没有动作，事情继续。）`
	if (messages.at(-1)?.role !== 'user')
		messages.push({ role: 'user', content: turn })
	else if (opening) messages[messages.length - 1].content += `\n${turn}`
	const { turns, names } = entangled(beats)
	if (turns >= 5 && !opening)
		messages[messages.length - 1].content +=
			`\n（和${names.join('、')}已经来回了 ${turns} 轮。如果还在追打、对峙、盘问或僵持，这次必须有个了结：得手、落败、受伤、被人打断都行，然后这些人退场，换成新的局面。如果是同行或谈心，就让本章的下一件事现在找上门。）`
	const notes = [
		where ? `时地：${where}` : '',
		`台上：${cast.map((c) => `${c.name}（${c.id}）`).join('、') || '没有别人'}`,
		`背景：${background ?? '无'}`,
		facts.length ? `已经发生：${facts.join('；')}` : '',
		items.length ? `随身：${items.join('、')}` : '',
		self ? `我的处境：${self}` : '',
		...people.map((p) => `${p.name}：${p.relation}，${p.view}`),
	]
	messages[messages.length - 1].content +=
		`\n\n（现在——${notes.filter(Boolean).join('。')}。这次正文写 6–12 行，在场的人都有反应，事情往前走一步。）`
	return messages
}

export interface StoryPromptInput {
	world: World
	/** 同系列前几卷的剧情。 */
	earlier?: string
	hooks: StoryHooks
	vocabulary: StoryVocabulary
	/** CG 编号 → 画面说明。 */
	cgs: ReadonlyMap<string, string>
	role: StoryRole
	anchor: StoryAnchor
	/** 眼下演到哪一章；进了下一章就不再是岔开的那一章。 */
	chapterId: string
	/** 最近几句，决定带上哪些人物和词条。 */
	recent: string
	language: string
	/** 创作者给编剧定的文风。 */
	style?: string
	/** 玩家补画过的地方：背景编号 → 时间与地点。 */
	places?: Readonly<Record<string, string>>
}

export function turnPrompt({
	world,
	earlier,
	hooks,
	vocabulary,
	cgs,
	role,
	anchor,
	chapterId,
	recent,
	language,
	style,
	places = {},
}: StoryPromptInput) {
	const at = locate(world, anchor)
	const index = at?.index ?? 0
	const lines = at?.scene.lines ?? []
	const line = at?.line ?? 0
	const outline = (scenes: readonly Scene[]) =>
		scenes
			.map((s) => `- ${s.title}：${hooks.get(s.sceneId)?.hook ?? ''}`)
			.join('\n')
	const chapter = world.scenes.filter((s) => s.chapterId === chapterId)
	const same = at?.scene.chapterId === chapterId
	const next = world.scenes[index + 1]
	const ahead = same
		? [lines.slice(line), next?.chapterId === chapterId ? next.lines : []]
		: [chapter[0]?.lines ?? []]
	const before = transcript(world, [
		...(world.scenes[index - 1]?.lines.slice(-8) ?? []),
		...lines.slice(0, line),
	])
	const scan = clip(before, 1500) + recent
	const near = new Set(
		world.scenes
			.slice(Math.max(0, index - 1), index + 3)
			.concat(same ? [] : chapter)
			.flatMap((s) => s.lines.map((l) => l.speaker)),
	)
	const people = vocabulary.cast.filter(
		(c) =>
			c.id !== role.characterId &&
			(near.has(c.id) ||
				scan.includes(c.name) ||
				(c.alias && scan.includes(c.alias))),
	)
	const bible = new Map(world.bible.character.map((c) => [c.id, c]))
	const me = role.characterId ? bible.get(role.characterId) : undefined
	const mine = vocabulary.cast.find((c) => c.id === role.characterId)
	const lore = world.entries.filter(
		(e) => !e.keys.length || e.keys.some((k) => scan.includes(k)),
	)
	// 玩家和别人的关系跟着这一局走，这里只给其他人彼此的。
	const here = new Map(people.map((c) => [c.id, c.name]))
	const bonds = world.bible.relation.flatMap(({ from, to, description }) =>
		here.has(from) && here.has(to)
			? [`- ${here.get(from)}、${here.get(to)}：${description}`]
			: [],
	)
	const name = role.name
	const faces = vocabulary.cast.filter((c) => c.faces.length > 1)
	return `你是一部互动视觉小说的叙述者。玩家扮演「${name}」，你演其他所有人和整个世界。故事刚从原作的某一刻岔开，由玩家的言行决定接下来怎么走。

# 玩家扮演
${name}：${me ? characterText(me) : role.about || '原作里没有的人，此刻就在现场。'}

# 其他人物
${people
	.map((c) => {
		const card = bible.get(c.id)
		return `## ${c.name}（${c.id}）${c.alias && c.alias !== c.name ? `——此刻只知道叫「${c.alias}」` : ''}
${card ? characterText(card) : ''}
${examples(world, c.id, c.name).slice(0, 500)}`
	})
	.join('\n\n')}

${bonds.length ? `# 他们彼此的关系（按整本书写的，此刻还没发生的不要当成已经发生）\n${bonds.join('\n')}\n\n` : ''}# 世界
${lore.map((e) => `- ${e.content.replaceAll('\n', ' ').slice(0, 300)}`).join('\n')}

${earlier ? `# 前几卷（早已发生、已经了结的事，不要当成眼下的事重演）\n${earlier}\n\n` : ''}# 之前的场次（依次）
${outline(world.scenes.slice(Math.max(0, index - 14), index)) || '（故事刚开始）'}

# 岔开前的剧本：「${at?.scene.title ?? ''}」
${clip(before, 3500)}

# 本章骨架
${outline(chapter)}

# 没人插手的话，接下来会是这样
${ahead
	.map((part) => transcript(world, part))
	.filter(Boolean)
	.join('\n---\n')
	.slice(0, 2600)}

骨架是世界原本的走向，不是必须照抄的剧本。${name}做过的事全部算数，不否定、不抹平，后面的事按改变后的情形重新推。同时用人物各自的目的、时间和意外，把故事自然带向本章的大事；大事怎么发生、谁赢谁输都可以不同。在场的人都不知道这些内容，绝不能说破。

# 怎么演
- 用${language}写。每次 6–12 行，有来有往，事情确实往前走一步，然后停在需要${name}回应或决定的地方。不要一次把事情办完，也不要原地打转。
- 绝不替${name}说话、做决定、写想法；玩家写出来的动作可以写它造成的结果。
- 标了“此刻只知道叫……”的人，人物名和旁白都用那个称呼，直到台词里报出别的名字；报出以后就改用新的，不再叫旧称呼。
- 每个人只知道自己见过、听过的事，会误会，会拒绝，会有自己的打算，不会顺着玩家。情绪有惯性，不会一句话就转变。
- 时间连着往前走。要跳到晚上或第二天，先用旁白交代过了多久；没交代之前，说话和背景都还是现在的时段。
- 没人说话的空当，让世界自己动：有人来了、时间到了、东西坏了。危险是真的，失败和死亡也会发生。
- 旁白用${name}的第一人称“我”，只写我看见、听见、碰到的，一行一两句，具体，不用套话。台词贴着各人的口吻，短，不解释设定。${
		style?.trim()
			? `
- 文风：${style.trim()}`
			: ''
	}

# 输出格式（逐行，不用 Markdown）
旁白：……
人物名：……
演出指令单独一行，写在相应的台词之前。人物编号是上面人物名后面括号里的英文：
@bg 背景编号    换地点或时间时用，编号里的时段要和此刻对得上。走到了下面都没有的地方就写 @bg none，用旁白把那里写清楚。可选：${[...vocabulary.backgrounds].map((id) => (places[id] ? `${id}（${places[id]}）` : id)).join('、')}
@show 人物编号    人物进场
@face 人物编号 表情    情绪变了就换。可选：${faces.map((c) => `${c.id}（${c.faces.join('、')}）`).join('；')}；其他人没有表情差分
@act 人物编号 shake|jump|nod    发抖或激动、吓一跳或雀跃、低头或点头。偶尔用
@hide 人物编号    人物走掉、跑出画面、倒下不起时写
${cgs.size ? `@cg 编号    正好演到画面描述的那一刻才用，之后写 @cg none 收起。可选：${[...cgs].map(([id, about]) => `${id}（${about}）`).join('；')}\n` : ''}${mine?.portrait ? `玩家自己（${mine.id}）一直在场，不用 @show，表情可以用 @face 跟着处境换。` : '玩家自己没有立绘，不写任何指令。'}

最后写下面几行。#时地、#在、#记、#心、#标、#可以每次都要，其余有变化才写：
#时地 时间 · 地点
#在 写到最后还在我眼前的人物编号，用逗号隔开；这一段里走掉、退进暗处、被带走的不列；没人就空着
#记 这次新发生、以后还算数的事：约定、伤、东西到了谁手里、哪里和原作不同了。只写新增的，一两条就够，没有就写“无”。
#心 人物名|变化|关系|他现在怎么看我    这次和我打过交道的人每人一行。变化是 -3 到 +3 的整数，大多数时候是 0 或 ±1；关系四个字以内。
#得 物品名：一句说明    我真的拿到手时写。失去时写 #失 物品名
#身 我现在的伤、处境或新本事，一句话
#标 我眼下最该做的事，一句话，只根据我已经知道的写
#完 仅当本章的大事已经有了结局才写，内容是一句话收尾。平时不要写
#可以 三个${name}现在可能会说的话或做的事，方向各不相同，每个不超过 18 字，用竖线隔开。动作整句放进括号，台词直接写。例如：（先退到墙边，看清他手里有什么）|你到底是谁？|别管我，你先走`
}
