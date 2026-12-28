import {
	introducedName,
	type StoryBeat,
	type StoryNow,
	type StoryStep,
	storyEventKinds,
} from '../../contract/story'

/** 台上能用的人：编号、正式名、眼下的称呼、可用表情。 */
export interface StoryCast {
	id: string
	name: string
	alias?: string
	/** 设定里记过的其他叫法。 */
	aliases?: readonly string[]
	faces: readonly string[]
	portrait: boolean
	handle?: string
}

export interface StoryVocabulary {
	me: { id?: string; name: string }
	cast: readonly StoryCast[]
	backgrounds: ReadonlySet<string>
	cgs: ReadonlySet<string>
	handles?: ReadonlyMap<string, string>
	/** 本次请求列出的演员；不能从全书序号猜一个陌生人的身份。 */
	available?: ReadonlySet<string>
	returning?: ReadonlySet<string>
	guests?: Map<string, StoryCast>
}

const after = (line: string, tag: string) => line.slice(tag.length).trim()
const none = /^(无|没有|none)[。.]?$/i
const motions = new Set(['shake', 'jump', 'nod'] as const)
type Motion = 'shake' | 'jump' | 'nod'

const number = /^P?(\d+)$/i

/** 署名、指令、在场和事件都在同一张表里找人。 */
function find(
	{ cast, available, returning, guests }: StoryVocabulary,
	label: string,
) {
	const name = label.trim()
	const digits = number.exec(name)?.[1]
	if (digits) {
		const handle = `P${digits}`
		return (
			guests?.get(handle) ??
			cast.find(
				(c) =>
					c.handle === handle &&
					(!available ||
						available.has(c.id) ||
						(name === handle && returning?.has(c.id))),
			)
		)
	}
	return (
		guests?.get(name) ??
		cast.find(
			(c) =>
				(c.id === name || c.alias === name || c.name === name) &&
				(!available || available.has(c.id) || returning?.has(c.id)),
		) ??
		cast.find(
			(c) =>
				c.aliases?.includes(name) &&
				(!available || available.has(c.id) || returning?.has(c.id)),
		)
	)
}

/** 新配角只存在于这次相遇及其后续走法里；画立绘不是登记身份的前提。 */
function guest(v: StoryVocabulary, label: string): StoryCast | undefined {
	if (!v.guests) return
	const digits = number.exec(label)?.[1]
	const key = digits ? `P${digits}` : label
	const name =
		digits ||
		v.cast.some(
			(c) =>
				c.alias !== label && (c.name === label || c.aliases?.includes(label)),
		)
			? `来客${v.cast.length + v.guests.size + 1}`
			: label
	const person = {
		id: `guest-${crypto.randomUUID()}`,
		name,
		alias: name,
		faces: [],
		portrait: false,
	}
	v.guests.set(key, person)
	return person
}

/** 每个请求只恢复听众共同知道的称呼。 */
export function recall(v: StoryVocabulary, called: StoryNow['called']) {
	for (const { id, name } of called) {
		const known = v.cast.find((c) => c.id === id)
		if (known) known.alias = name
	}
}

/** 只在这句确实演出后更新后续称呼。 */
export function introduce(v: StoryVocabulary, beat: StoryBeat) {
	if (!beat.name || beat.me) return
	const speaker = find(v, beat.characterId ?? beat.name)
	if (!speaker || speaker.id === v.me.id) return
	if (speaker.alias) beat.name = speaker.alias
	if (speaker.alias === speaker.name) return
	const name = introducedName(beat.text, speaker.name, speaker.aliases)
	if (name) speaker.alias = beat.name = name
}

function direction(line: string, v: StoryVocabulary): StoryStep[] {
	const [op, token = '', value = ''] = line.slice(1).split(/\s+/)
	const target = v.handles?.get(token) ?? token
	if (op === 'bg' && target) {
		// 时段没画过就用同一地点的另一张；地点没画过就收起旧背景，别让人还站在原处。
		const place = target.split('/')[0]
		const assetId = v.backgrounds.has(target)
			? target
			: ([...v.backgrounds].find((id) => id.split('/')[0] === place) ?? null)
		return [{ type: 'bg', assetId }]
	}
	if (op === 'cg')
		return target === 'none' || v.cgs.has(target)
			? [{ type: 'cg', assetId: target === 'none' ? null : target }]
			: []
	const person = find(v, target.split('/')[0])
	if (!person) return []
	const characterId = person.id
	const face = value.split('/').at(-1) ?? ''
	if (op === 'show')
		return [
			{ type: 'show', characterId },
			...(person.faces.includes(face)
				? [{ type: 'face' as const, characterId, face }]
				: []),
		]
	if (op === 'hide') return [{ type: 'hide', characterId }]
	if (!person.portrait) return []
	if (op === 'face')
		return person.faces.includes(face)
			? [{ type: 'face', characterId, face }]
			: []
	if (op === 'act' && motions.has(value as Motion))
		return [{ type: 'act', characterId, motion: value as Motion }]
	return []
}

function record(line: string, v: StoryVocabulary): StoryStep[] {
	const tag = line.slice(0, 3)
	const body = after(
		line,
		line.startsWith('#时地') ? '#时地' : line.slice(0, 2),
	)
	switch (tag.slice(0, 2)) {
		case '#事': {
			const [id, action, who, to, from, replaces, text] = body
				.split(/[|｜]/)
				.map((x) => x.trim())
			const kind = storyEventKinds.find((k) => k === action)
			const person = (name: string) =>
				name === 'me' || name === '我' ? 'me' : find(v, name)?.id
			const actor = person(who)
			const source = from !== '-' ? person(from) : undefined
			if (
				!id ||
				!kind ||
				!actor ||
				!text ||
				(from !== '-' && !source) ||
				(kind === 'rumor' && !source)
			)
				return []
			const witnesses = to
				.split(/[，,、\s]+/)
				.flatMap((name) => person(name) ?? [])
			return [
				{
					type: 'event',
					id,
					kind,
					actor,
					witnesses,
					...(source ? { source } : {}),
					...(replaces !== '-' ? { replaces } : {}),
					text,
				},
			]
		}
		case '#时':
			return body ? [{ type: 'where', text: body }] : []
		case '#在':
			return [
				{
					type: 'present',
					characterIds: body
						.split(/[，,、\s]+/)
						.flatMap((name) => find(v, name)?.id ?? []),
				},
			]
		case '#记':
			return body
				.split(/[；;|｜]/)
				.map((x) => x.trim())
				.filter((x) => x && !none.test(x))
				.map((text) => ({ type: 'fact', text }))
		case '#心': {
			const [name = '', change = '', relation = '', view = ''] = body
				.split(/[|｜]/)
				.map((x) => x.trim())
			const person = find(v, name)
			if (!person || !view || person.id === v.me.id) return []
			const shift = Number.parseInt(change.replace('＋', '+'), 10) || 0
			return [
				{
					type: 'attitude',
					characterId: person.id,
					// 正在动手的人不会“多了几分好感”。
					change: Math.max(
						-3,
						Math.min(/[敌仇]/.test(relation) ? 0 : 3, shift),
					),
					relation,
					view,
				},
			]
		}
		case '#得': {
			const separator = body.search(/[：:]/)
			const name = separator < 0 ? body : body.slice(0, separator).trim()
			const note = separator < 0 ? '' : body.slice(separator + 1).trim()
			return name && !none.test(name) ? [{ type: 'gain', name, note }] : []
		}
		case '#失':
			return body && !none.test(body) ? [{ type: 'lose', name: body }] : []
		case '#身':
			return body && !none.test(body) ? [{ type: 'self', text: body }] : []
		case '#标':
			return body ? [{ type: 'goal', text: body }] : []
		case '#完':
			return body && !none.test(body) ? [{ type: 'ending', text: body }] : []
		case '#可': {
			const choices = after(line, '#可以')
				.split(/[|｜；;]/)
				.map((x) => x.trim())
				.filter(Boolean)
				.slice(0, 3)
			return choices.length ? [{ type: 'choices', choices }] : []
		}
	}
	return []
}

// 模型偶尔忘了换行，把记录粘在台词后面。
const glued = /(?=#(?:时地|可以|[事在记心得失身标完]) )/

/** 模型写的一行 → 界面能直接执行的步骤；认不出的编号丢掉，不拖住演出。 */
export function parseStoryLine(raw: string, v: StoryVocabulary): StoryStep[] {
	return raw.split(glued).flatMap((line) => parseLine(line, v))
}

function parseLine(raw: string, v: StoryVocabulary): StoryStep[] {
	const line = raw.trim().replace(/^[-*]\s+/, '')
	if (!line) return []
	if (line[0] === '@') return direction(line, v)
	if (line[0] === '#') return record(line, v)
	const spoken = /^([^：:]{1,20})[：:]\s*(.+)$/.exec(line)
	const label = spoken?.[1].replace(/[（(].*$/, '').trim()
	if (!spoken || !label || label === '旁白')
		return [{ type: 'say', text: spoken?.[2] ?? line }]
	// 玩家的话只能由玩家说。
	if (label === v.me.name || label === '我' || label === 'me') return []
	const person = find(v, label) ?? guest(v, label)
	if (person && person.id === v.me.id) return []
	return [
		{
			type: 'say',
			...(person ? { characterId: person.id } : {}),
			name: person
				? (person.alias ?? person.name)
				: number.test(label)
					? '陌生人'
					: label,
			text: spoken[2].trim().replace(/^「([^」]*)」$/, '$1'),
		},
	]
}
