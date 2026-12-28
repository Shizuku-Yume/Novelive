import type {
	StoryAnchor,
	StoryBeat,
	StoryNow,
	StoryRole,
} from '../../contract/story'
import { introducedName } from '../../contract/story'
import type { StoryCast, StoryVocabulary } from './parse'
import type { World } from './world'

type Scene = World['scenes'][number]
export type StoryHooks = ReadonlyMap<string, { hook: string }>

/** 原作内容逐字保留。署名按行推进，不能倒用场末的称呼。 */
export function sourceLines(
	scene: Scene,
	cast: readonly StoryCast[],
	me?: string,
) {
	const people = new Map(cast.map((c) => [c.id, c]))
	const labels = new Map<string, string>()
	let heard = 0
	return scene.lines.flatMap((line) => {
		if (line.inner && (!me || line.speaker !== me)) return []
		const c = line.speaker && people.get(line.speaker)
		let label = '旁白'
		if (!line.narration) {
			label = '某人'
			if (c) {
				const alias =
					line.alias &&
					!line.alias.includes(c.name) &&
					!/^P?\d+$/i.test(line.alias)
						? line.alias
						: undefined
				const known = labels.get(c.id)
				label =
					c.id === me
						? '我'
						: known === c.name
							? known
							: (alias ?? known ?? c.alias ?? '某人')
				if (c.id !== me && !line.inner) {
					label = introducedName(line.text, c.name, c.aliases) ?? label
					labels.set(c.id, label)
				}
			}
			if (!line.inner) heard++
		}
		return [
			{
				line,
				label,
				heard,
				labels: line.narration ? new Map(labels) : undefined,
			},
		]
	})
}

export function sceneCast(
	scene: Scene,
	cast: readonly StoryCast[],
	me?: string,
) {
	const ids = new Set(scene.opening.sprites.map((id) => id.split('/')[0]))
	for (const l of scene.lines) if (l.speaker && !l.inner) ids.add(l.speaker)
	return cast.filter((c) => ids.has(c.id) && c.id !== me)
}

function locate(world: World, anchor: StoryAnchor) {
	const index = world.scenes.findIndex((s) => s.sceneId === anchor.sceneId)
	const scene = world.scenes[index]
	if (!scene) return
	const line = anchor.lineId
		? scene.lines.findIndex((l) => l.id === anchor.lineId)
		: 0
	return { index, scene, line: Math.max(0, line) }
}

/** 岔开时大家怎么称呼每个人：还没报过姓名的只有外号。 */
export function callings(world: World, anchor: StoryAnchor) {
	const at = locate(world, anchor)
	const called = new Map<string, string>()
	if (!at) return called
	const { scene, line } = at
	for (const l of scene.lines.slice(0, line))
		if (l.speaker && !l.inner && !l.narration && l.alias)
			called.set(l.speaker, l.alias)
	return called
}

/** 同一场戏换成玩家的眼睛看：旁白改第一人称，别人的心思只剩看得见的样子。 */
export function viewPrompt(
	source: ReturnType<typeof sourceLines>,
	role: StoryRole,
	language: string,
) {
	const me = role.characterId
	const rows = source.map(
		({ line, label }) => `${line.id}|${label}|${line.text}`,
	)
	return `下面是视觉小说的一场戏，每行是「编号|说话人|内容」。玩家扮演「${role.name}」${me ? '' : `（${role.about || '原作里没有的人'}；此刻就在一旁）`}。把旁白改写成${role.name}的第一人称：
- 剧本里不管用名字还是用“女人”“少女”“他”指代${role.name}，一律改成“我”。描写我长相的句子改成我此刻的动作或我打量别人的样子，我不会看见自己的脸。
- 原文如果跟着别人的视线走，就掉转过来，从我这边看他。例：扮演店主时，「客人紧张地盯着店主，觉得他很可怕」→「客人盯着我看，肩膀绷得很紧」。
- 我自己的动作、感受和想法写成“我”；原文没写我的想法时，可以按性格补半句，不加新情节。
- 别人的想法我不知道，改成我看得见、听得见的神态动作。我不可能知道的说明删到只剩眼前的画面。
- 还没报过姓名的人，只用这一行之前的公开称呼或外观代称。原文提到的姓名不代表我认出了现场的人，不要提前写出真名。文字干净，长短和原文差不多，用${language}写。
只改旁白，台词不动。按「编号|新旁白」逐行输出全部旁白，不要漏，不要输出别的。
${rows.join('\n')}`
}

/** 每场一句“眼下的麻烦”和张力，给挑开局用。 */
export const hooksPrompt = (
	cast: readonly StoryCast[],
	scenes: readonly Scene[],
	language: string,
) => `下面是一章视觉小说剧本，按场次编号。为每一场写一句开局提示：此刻正在发生什么、有什么麻烦等人处理。16–32 字，现在进行时，不剧透结果，不写“你”，不评价，用${language}写。再给 1–5 的张力分。
只用开场可见的外貌、职业或公开称呼，不能写出人物真名或推断身份。只输出 JSON 数组，每项 {"scene":"场次编号","hook":"…","heat":3}。

${scenes
	.map((s) => {
		const opening = s.lines
			.slice(0, Math.max(1, Math.min(5, s.lines.length - 1)))
			.filter((l) => !l.inner)
		const rows = sourceLines({ ...s, lines: opening }, cast).map(
			({ line, label }) => `${label}：${line.text}`,
		)
		return `## ${s.sceneId}\n${rows.join('\n')}`
	})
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
	{ where, self, goal, cast, background, facts, items, people }: StoryNow,
	opening?: string,
	evidence: readonly string[] = [],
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
		? '（翻到下一章。交代经过的时间和新地点，从我已造成的后果出发，不能重演已被阻止或解决的事，未完成的约定仍然有效。）'
		: `（${role.name}没有动作，事情继续。）`
	if (messages.at(-1)?.role !== 'user')
		messages.push({ role: 'user', content: turn })
	else if (opening) messages[messages.length - 1].content += `\n${turn}`
	const { turns, names } = entangled(beats)
	if (turns >= 5 && !opening)
		messages[messages.length - 1].content +=
			`\n（和${names.join('、')}已经来回了 ${turns} 轮。别重复盘问或僵持，按先前选择和各自立场给出具体后果，不必强行退场或收尾。）`
	const notes = [
		where ? `时地：${where}` : '',
		`台上：${cast.map((c) => `${c.name}（${c.id}）`).join('、') || '没有别人'}`,
		`背景：${background ?? '无'}`,
		facts.length ? `已经发生：${facts.join('；')}` : '',
		items.length ? `随身：${items.join('、')}` : '',
		self ? `我的处境：${self}` : '',
		goal ? `目标：${goal}` : '',
		evidence.length
			? `亲历与消息（rumor 是听说，denial 是否认，inference 是推断，都不是事实；看取代关系和新证据再行动）：\n${evidence.join('\n')}`
			: '',
		...people.map((p) => `${p.name}：${p.relation}，${p.view}`),
	]
	messages[messages.length - 1].content +=
		`\n\n（现在——${notes.filter(Boolean).join('。')}。这次正文写 6–12 行，在场的人都有反应，事情往前走一步。）`
	return messages
}

export interface StoryPromptInput {
	deferSpeech?: boolean
	style?: string
	incoming?: readonly string[]
	heard?: readonly StoryBeat[]
	vocabulary: StoryVocabulary
	actors: readonly string[]
	language: string
	pressure?: string
	mode?: 'solo' | 'away' | 'private'
}

export function turnPrompt({
	vocabulary: v,
	deferSpeech,
	actors,
	language,
	pressure,
	mode,
	style,
	incoming = [],
	heard = [],
}: StoryPromptInput) {
	const people = v.cast.filter((c) => actors.includes(c.id))
	const catalog = people
		.map((c) => {
			const samples = heard
				.filter((b) => b.characterId === c.id && !b.me && !b.private)
				.slice(-2)
				.map((b) => `「${b.text.slice(0, 90)}」`)
			return `${c.handle ? `${c.handle}：` : ''}${c.alias ?? '某人'}${c.faces.length ? `；表情 ${c.faces.join('、')}` : ''}${samples.length ? `；刚才的口吻：${samples.join(' ')}` : ''}`
		})
		.join('\n')
	const arrivals = v.cast
		.filter(
			(c) =>
				incoming.includes(c.id) && !actors.includes(c.id) && c.id !== v.me.id,
		)
		.map((c) => (c.handle ? `${c.handle}（${c.alias ?? '某人'}）` : c.alias))
	const events = `#事 新编号|类别|行动者|亲历者（逗号隔开）|消息来自谁或-|取代的旧编号或-|事情
事件编号不可复用，玩家编号 me。类别：witness 亲见，rumor 听到的说法（来源填说话人），denial 否认，inference 推断，plan 私人打算，promise 新承诺，kept 履行，missed 错过，refused 明确拒绝履行，resolved 本章大事已解决或避免，time 明确经过时间，transfer 交接（行动者是新主人，来源是原主人，事情只写物品名，不再写 #得 或 #失）。
逐条核对“待核对”的编号。各自能单独履行的承诺分开记。重申不另立约；双方已改定条件，用新编号写 promise，取代栏填原约编号，完整保留仍有效的条件。改约不是履约，单方提议不撤旧约，另加的独立承诺不填取代。
对照本轮演出的行动与结果，包括按条件接应、交接或离开。仅发出信号、尝试或推测不算完成；确已履行、错过或拒绝的每条现行约定及打算各写一行 #事：行动者照抄原行动者，类别用 kept、missed 或 refused，亲历者只列实际见证者，取代栏填对应编号。即使双方都已履约也要分别记，不用 #记、#身、#完 或 resolved 代替。结果不明仍待核对。`
	const rules = `用${language}写。人物只凭自己的亲历、消息和约定按立场行动，可以拒绝玩家、质疑矛盾、因反证改口。说法、否认和相信都不证明事情属实。没有独立依据，不得为迎合说法凭空补出物证、证人或巧合。
提到名字不等于指认现场某人。没报过姓名的人，旁白、台词、事件、目标和选项都只能用眼下的公开称呼指代，绝不写出真名。可以引用、询问或否认听过的姓名，不得据此认人。若本人有依据并愿意确认身份，用“我叫…”或“我是…”说清姓名，不只答“是”。
台词署名、指令和记录照抄人物表完整编号（含 P），不写裸数字，不自编编号。${style?.trim() ? `\n文风：${style.trim()}` : ''}\n${catalog}`
	if (mode === 'away')
		return `${rules}\n你在场外。玩家已行动或时间经过；只根据自己的打算判断能否赴约、求援、错过时机或拒绝。不得假定玩家在场。只输出取代约定的 #事，亲历者只写自己，时机未到写“无”。\n${events}`
	if (mode === 'solo')
		return `${rules}\n只扮演上面这一个人。根据你亲历的变化，用“人物编号：台词”说一句对玩家公开的话，或者保持沉默，写“无”。不要旁白，不写私下想法。`
	const handles = Array.from(v.handles?.keys() ?? [])
	return `你是一部互动视觉小说的叙述者。${rules}
${mode === 'private' ? '这是私下对话，只有列出的对象听到。对方也私下回答，不让其他人听见。' : ''}
${deferSpeech ? '只有已在场的编号能说话。新来的人只写 @show 和能看见的动作，下一轮再开口。' : '没有编号的新配角先用可区分、不含空格的公开称呼署名说话，#在、#心、#事沿用同一称呼。'}
${mode !== 'private' && arrivals.length ? `附近可能登场：${arrivals.join('、')}。若有理由相遇，先 @show 编号，写眼前的到来，#在 列出新到者。来人不知先前的谈话。` : ''}
${pressure ? `眼前的压力：${pressure}。只是起因；承认玩家带来的变化，已解决的事不要重演。` : ''}
写 6–12 行。旁白用第一人称“我”，只写已提交言行的可见后果和我能感知的外界变化，不复述或扩写我的话，不替我认人、判断、承诺或追加动作。请求或尝试不等于成功。未决定的行动留给 #可以。时间跳跃先交代。本章大事解决或被阻止才收尾，沿实际后果发展，不照搬原作。
旁白：正文
人物编号：……
演出指令单独一行，写在相应的台词之前。@show 编号、@hide 编号、@face 编号 表情、@act 编号 shake|jump|nod。@bg 换背景（${handles.filter((h) => h.startsWith('B')).join('、')}或 none），@cg 换插图（${handles.filter((h) => h.startsWith('C')).join('、')}或 none）。
最后输出：
#时地 时间 · 地点
#在 仍在场的人物编号，逗号隔开
${events}
#记 只记玩家亲历的其他新事实；未经核实的说法、否认和推断只用相应 #事，不写成事实
#心 人物编号|变化（-3 到 3）|关系|从刚才言行看得出的态度
#得 物品名：说明（确实获得才写；失去时写 #失 物品名）
#身 我现在的处境
#标 从已知情况得出的目标
#完 仅当本章大事已解决或被避免时写结局
#可以 三个我现在可能说的话或动作，用竖线隔开，动作放在括号中。只基于我亲历的事，不能暗示他人的秘密。`
}
