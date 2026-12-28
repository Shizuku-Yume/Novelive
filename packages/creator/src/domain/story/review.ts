import { introducedName, type StoryStep } from '../../contract/story'
import type { StoryCast } from './parse'

export type StoryAsk = (
	systemPrompt: string,
	messages: { role: 'user' | 'assistant'; content: string }[],
	onLine: (line: string) => void,
) => Promise<unknown>

/** 正常行同步演出。只有要修句时才暂停，从该句开始排队；不并发使用同一个模型会话。 */
export async function checkedStream<T>(
	stream: (push: (item: T) => void) => Promise<unknown>,
	accept: (item: T) => void | (() => Promise<void>),
) {
	const queue: { repair?: (() => Promise<void>) | void; tail: T[] } = {
		tail: [],
	}
	await stream((item) => {
		if (queue.repair) queue.tail.push(item)
		else queue.repair = accept(item)
	})
	if (!queue.repair) return
	await queue.repair()
	for (const item of queue.tail) await accept(item)?.()
}

export interface Review {
	ask: StoryAsk
	cast: readonly StoryCast[]
	heard: readonly string[]
	known?: ReadonlySet<string>
}

const keep = '[保留原句]'

function outsideQuote(text: string, name: string) {
	let start = 0
	for (const quote of text.matchAll(
		/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu,
	)) {
		if (text.slice(start, quote.index).includes(name)) return true
		start = quote.index + quote[0].length
	}
	return text.slice(start).includes(name)
}

/** 听过姓名不等于认出了眼前的人。只有叙述眼前事实时，两者才需要模型区分。
 * 每个有疑问的字段只发一次请求，模型可以明确判定只是提名，不能代写提名。 */
export function checkText(
	{ ask, cast, heard, known }: Review,
	text: string,
	step?: StoryStep,
) {
	const factual =
		!step ||
		(step.type === 'say' && !step.name) ||
		step.type === 'fact' ||
		step.type === 'ending' ||
		(step.type === 'event' &&
			(step.kind === 'witness' || step.kind === 'resolved'))
	const labels = new Set<string>()
	let canKeep = true
	function inspect(value: string, retry: boolean) {
		for (const c of cast) {
			if (!c.alias) continue
			const self = step?.type === 'say' && step.characterId === c.id
			const introduced = self
				? introducedName(text, c.name, c.aliases)
				: undefined
			if (
				retry &&
				self &&
				introducedName(value, c.name, c.aliases) !== introduced
			)
				return true
			for (const name of [c.name, ...(c.aliases ?? [])]) {
				if (
					!name ||
					!value.includes(name) ||
					c.alias.includes(name) ||
					known?.has(name) ||
					introduced?.includes(name)
				)
					continue
				const mentioned = heard.some((line) => line.includes(name))
				if (mentioned && (!factual || !outsideQuote(value, name))) continue
				if (retry) return true
				if (!mentioned) canKeep = false
				labels.add(c.alias)
			}
		}
		return labels.size > 0 && !retry
	}
	if (!inspect(text, false)) return
	return async () => {
		const lines: string[] = []
		await ask(
			`只重写这一句。${canKeep ? `先判断是提及一个名字，还是把它用作眼前人物的身份。若只是提及、等候、转述、否认或身份仍未确认，没有把姓名与眼前人物等同，只输出 ${keep}，绝不能删改原提名。若用该名指代眼前行动者或断言其身份，` : ''}未公开的姓名或别名改用给出的公开称呼，不改变原语言、说话人、动作、事实、语气及引语。改写时只输出一行正文，不要署名、编号、指令、记录或解释。`,
			[
				{
					role: 'user',
					content: `公开称呼：${[...labels].join('、')}\n原句：${text}`,
				},
			],
			(line) => {
				if (line.trim()) lines.push(line.trim())
			},
		)
		const [result] = lines
		if (canKeep && lines.length === 1 && result === keep) return text
		if (
			lines.length !== 1 ||
			result.includes(keep) ||
			/[\r\n#@|｜]|^[^：:]{1,20}[：:]/u.test(result) ||
			inspect(result, true)
		)
			throw new Error('重写的一句仍有未公开的姓名或格式不符，请重试。')
		return result
	}
}

/** 只把单个文本字段交给修句请求。返回的字符串永远不再进入步骤解析器。 */
export function checkStep(
	review: Review,
	step: StoryStep,
	publish: () => void,
) {
	const fixes: (() => Promise<void>)[] = []
	function field(text: string, put: (value: string) => void) {
		const fix = checkText(review, text, step)
		if (fix) fixes.push(async () => put(await fix()))
	}
	if ('text' in step) {
		field(step.text, (s) => {
			step.text = s
		})
	} else if (step.type === 'choices') {
		for (const [i, choice] of step.choices.entries())
			field(choice, (s) => {
				step.choices[i] = s
			})
	} else if (step.type === 'attitude') {
		field(step.relation, (s) => {
			step.relation = s
		})
		field(step.view, (s) => {
			step.view = s
		})
	} else if (step.type === 'gain' || step.type === 'lose') {
		field(step.name, (s) => {
			step.name = s
		})
		if (step.type === 'gain')
			field(step.note, (s) => {
				step.note = s
			})
	}
	if (!fixes.length) {
		publish()
		return
	}
	return async () => {
		for (const fix of fixes) await fix()
		publish()
	}
}
