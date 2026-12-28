import {
	openCommitments,
	replacesCommitment,
	type StoryAnchor,
	type StoryBeat,
	type StoryNow,
	type StoryOccurrence,
	type StoryRole,
	type StoryRunHead,
	type StoryStep,
} from '@novelive/creator/contract'
import { emptyStage, slotX } from '@novelive/format/playback'
import type { StageSlot, StageState } from '@novelive/player/contract'
import { scoped } from '../../i18n'

const t = scoped('story')

/** 故事记住的事：只在变了的那一句存一份。 */
export interface Memo {
	/** 逻辑上的在场者；舞台最多放三张立绘。 */
	present?: string[]
	where: string
	goal: string
	self: string
	facts: string[]
	items: Record<string, string>
	people: Record<string, { score: number; relation: string; view: string }>
}

/** 剧本播到哪里：某一场的第几拍。 */
export interface Cursor {
	chapterId: string
	sceneId: string
	beat: number
}

export interface Beat {
	private?: true
	audience?: string[]
	revealed?: Record<string, string>
	eventCount?: number
	me?: true
	inner?: true
	characterId?: string
	name?: string
	text: string
	/** 读完这句时的样子；和上一句相同就不重复存。 */
	stage?: StageState
	memo?: Memo
	/** 只有照原作播出的句子才有：读完它之后该播哪一拍。 */
	cursor?: Cursor
	lineId?: string
	/** 玩家让画下的这一幕。 */
	picture?: string
	chapterId: string
}

export interface RunState {
	from?: StoryRunHead['from']
	events?: StoryOccurrence[]
	pending?: {
		prefix: StoryBeat[]
		input: string
		recipient?: string
		opening?: string
	}
	start: { chapterId: string; sceneId: string }
	beats: Beat[]
	cursor: Cursor
	/** 从哪一句岔开，岔开后的第一句是第几条。没岔开就没有。 */
	anchor?: StoryAnchor
	divergedAt?: number
	chapterId: string
	stage: StageState
	memo: Memo
	ending?: string
	/** 玩家在终章选择停在这里；从回看另走的线不继承。 */
	routeFinished?: true
	choices: string[]
}

export interface Run {
	runId: string
	role: StoryRole
	state: RunState
}

const emptyMemo = (): Memo => ({
	where: '',
	goal: '',
	self: '',
	facts: [],
	items: {},
	people: {},
})

export function newRun(
	role: StoryRole,
	start: RunState['start'],
	stage: StageState = emptyStage(),
): Run {
	return {
		runId: crypto.randomUUID(),
		role,
		state: {
			start,
			beats: [],
			cursor: { ...start, beat: 0 },
			chapterId: start.chapterId,
			stage,
			memo: emptyMemo(),
			choices: [],
		},
	}
}

/** 记下玩家读到的一句。 */
export function record(state: RunState, beat: Omit<Beat, 'chapterId'>) {
	const last = <K extends 'stage' | 'memo'>(key: K) =>
		state.beats.findLast((b) => b[key])?.[key]
	const changed = (a: unknown, b: unknown) =>
		JSON.stringify(a) !== JSON.stringify(b)
	const here = new Set(present(state))
	if (beat.characterId && !beat.me) here.add(beat.characterId)
	state.beats.push({
		...beat,
		...(beat.audience &&
		(!beat.me || [...here].some((id) => !beat.audience?.includes(id)))
			? { private: true as const }
			: {}),
		audience: beat.inner
			? ['me']
			: [
					'me',
					...(beat.audience ?? [...here]).filter(
						(id) => here.has(id) && id !== 'me',
					),
				],
		eventCount: state.events?.length ?? 0,
		chapterId: state.chapterId,
		...(changed(last('stage'), state.stage)
			? { stage: structuredClone(state.stage) }
			: {}),
		...(changed(last('memo'), state.memo)
			? { memo: structuredClone(state.memo) }
			: {}),
	})
}

/** 回到某一句，从那里另走一条；原来那条由调用方留着。 */
export function rewind({ runId, role, state }: Run, index: number): Run {
	const picked = state.beats[index]
	// 点自己说过的话，是想换一句说；点别人的话，是从他说完接着来。
	const beats = structuredClone(
		state.beats.slice(0, picked.me ? index : index + 1),
	)
	const diverged =
		state.divergedAt !== undefined && beats.length > state.divergedAt
	return {
		runId: crypto.randomUUID(),
		role,
		state: {
			start: state.start,
			from: { runId, beats: beats.length },
			beats,
			events: state.events?.slice(0, beats.at(-1)?.eventCount ?? 0),
			cursor: beats.findLast((b) => b.cursor)?.cursor ?? {
				...state.start,
				beat: 0,
			},
			...(diverged
				? { anchor: state.anchor, divergedAt: state.divergedAt }
				: {}),
			chapterId: beats.at(-1)?.chapterId ?? state.start.chapterId,
			stage: structuredClone(
				beats.findLast((b) => b.stage)?.stage ?? emptyStage(),
			),
			memo: structuredClone(beats.findLast((b) => b.memo)?.memo ?? emptyMemo()),
			choices: [],
		},
	}
}

/** 摘要只略过完全相同的表述。交付和取回是不同事件，不能按字面相似度覆盖。 */
export function remember(facts: string[], fact: string) {
	if (!facts.includes(fact)) facts.push(fact)
}

/** 旧存档可能只有数字署名，不能据此补认角色或更改原始发言。 */
export function beatLabel(beat: Beat) {
	const digits = !beat.me && beat.name && /^P?(\d+)$/i.exec(beat.name)
	return digits ? t('来客{{number}}', { number: digits[1] }) : beat.name
}

export function knownName(
	state: RunState,
	id: string,
	through = state.beats.length - 1,
) {
	let label: string | undefined
	for (let i = through; i >= 0; i--) {
		const beat = state.beats[i]
		if (beat.revealed?.[id]) return beat.revealed[id]
		if (beat.characterId === id) label ??= beatLabel(beat)
	}
	return label
}

const present = (state: RunState) =>
	state.memo.present ?? onStage(state.stage).map((c) => c.characterId)

export function factText(
	{ kind, text, source, actor }: StoryOccurrence,
	name: (id: string) => string,
) {
	if (kind === 'transfer')
		return t('{{from}}把{{item}}交给{{to}}', {
			from: name(source ?? ''),
			item: text,
			to: name(actor),
		})
	if (kind === 'rumor') return t('听说：{{text}}', { text })
	if (kind === 'denial') return t('否认：{{text}}', { text })
	return text
}

// 由解决事件推得的结局仍显示在最后一句，但不让后来入场的人补听。
export type StoryEnding = Extract<StoryStep, { type: 'ending' }> & {
	witnesses?: string[]
}

/** 只结算已演到的步骤。回退只截断事件表，避免每句都复制整条线。 */
export function applyStoryEvent(
	state: RunState,
	step:
		| Exclude<StoryStep, { type: 'ending' }>
		| StoryEnding
		| { type: 'chapter'; text: string },
	role: StoryRole,
): boolean | StoryEnding {
	const { memo, beats, chapterId } = state
	const here = present(state).filter((id) => id !== role.characterId)
	// 记录行可以写在退场之后。只在本轮已演出的句子里，找双方真正同场的最后一拍。
	let beat = Math.max(0, beats.length - 1)
	const participants =
		step.type === 'event'
			? [step.actor, ...(step.source ? [step.source] : [])]
			: step.type === 'attitude'
				? [step.characterId]
				: []
	const start = beats.length - (state.pending?.prefix.length ?? 0)
	if (participants.length)
		for (let i = beats.length - 1; i >= start; i--) {
			const seen = beats[i].audience
			if (seen && participants.every((id) => seen.includes(id))) {
				beat = i
				break
			}
		}
	const current = beats[beat]
	const audience =
		beat >= start && current?.audience
			? current.audience
			: [
					'me',
					...here.filter(
						(id) => !current?.audience || current.audience.includes(id),
					),
				]
	state.events ??= []
	const events = state.events
	// 模型在段末才交回记录。按动作发生的句子插入事件，只把这一次的变化补进
	// 后续已保存的记事，不把退场后的在场者或后一句的情节倒灌回来。
	function commit(event: StoryOccurrence, update?: (snapshot: Memo) => void) {
		if (beat === beats.length - 1 || !current) {
			events.push(event)
			return
		}
		const count = current.eventCount ?? 0
		events.splice(count, 0, event)
		if (update && !current.memo) {
			const prior = beats.findLast((b, i) => i < beat && !!b.memo)
			current.memo = prior?.memo ? structuredClone(prior.memo) : emptyMemo()
		}
		for (let i = beat; i < beats.length; i++) {
			const saved = beats[i]
			saved.eventCount = (saved.eventCount ?? 0) + 1
			if (saved.memo) update?.(saved.memo)
		}
	}
	function append(
		kind: StoryOccurrence['kind'],
		text: string,
		actor = 'me',
		witnesses = audience,
		update?: (snapshot: Memo) => void,
	) {
		commit(
			{
				id: `@${beat}:${events.length}`,
				...(current?.private && kind !== 'chapter'
					? { private: true as const }
					: {}),
				kind,
				text,
				actor,
				witnesses,
				beat,
				chapterId,
			},
			update,
		)
	}
	switch (step.type) {
		case 'show':
		case 'say':
			if (
				step.characterId &&
				step.characterId !== role.characterId &&
				!here.includes(step.characterId)
			)
				memo.present = [...here, step.characterId]
			return false
		case 'hide':
			memo.present = here.filter((id) => id !== step.characterId)
			return false
		case 'present':
			memo.present = [
				...new Set(step.characterIds.filter((id) => id !== role.characterId)),
			]
			return false
		case 'chapter':
			append('chapter', step.text, 'me', ['me'])
			memo.present = []
			return true
		case 'ending':
			append('ending', step.text, 'me', step.witnesses)
			return false
		case 'where':
		case 'self':
		case 'goal':
			if (memo[step.type] !== step.text) {
				memo[step.type] = step.text
				append(
					step.type,
					step.text,
					'me',
					step.type === 'where' ? audience : ['me'],
				)
			}
			return true
		case 'fact':
			append('witness', step.text)
			remember(memo.facts, step.text)
			return true
		case 'gain': {
			const owner = events.findLast(
				(e) =>
					e.text === step.name && ['gain', 'lose', 'transfer'].includes(e.kind),
			)
			if (!(step.name in memo.items) && (!owner || owner.kind === 'lose')) {
				memo.items[step.name] = step.note
				append('gain', step.name)
			}
			return true
		}
		case 'lose':
			if (Object.hasOwn(memo.items, step.name)) {
				delete memo.items[step.name]
				append('lose', step.name)
			}
			return true
		case 'attitude': {
			const { characterId, change, relation, view } = step
			if (!audience.includes(characterId)) return true
			memo.people[characterId] = {
				score: (memo.people[characterId]?.score ?? 0) + change,
				relation,
				view,
			}
			append('attitude', view, characterId, ['me', characterId], (saved) => {
				saved.people[characterId] = { ...memo.people[characterId] }
			})
			return true
		}
		case 'event': {
			const { type: _, ...change } = step
			if (change.id.startsWith('@') || events.some((e) => e.id === change.id))
				return true
			const index = events.findIndex((e) => e.id === change.replaces)
			const previous = events[index]
			const outcome = ['kept', 'missed', 'refused'].includes(change.kind)
			if (change.replaces && !previous?.witnesses.includes(change.actor))
				return true
			if (change.source && !audience.includes(change.source)) return true
			if (outcome || (change.kind === 'promise' && change.replaces)) {
				if (
					!previous ||
					!replacesCommitment(previous, change) ||
					events.some((e) => replacesCommitment(previous, e))
				)
					return true
			}
			if (outcome) {
				if (
					!beats.some((b, i) => i > previous.beat && b.me) &&
					!events.some(
						(e, i) =>
							i > index && ['time', 'where', 'chapter'].includes(e.kind),
					)
				)
					return true
			}
			if (!audience.includes(change.actor) && !outcome) return true
			if (change.kind === 'transfer') {
				const { actor, source, text: item } = change
				if (!source || actor === source || !audience.includes(actor))
					return true
				const last = events.findLast(
					(e) =>
						e.text === item && ['gain', 'lose', 'transfer'].includes(e.kind),
				)
				if (last && (last.kind === 'lose' || last.actor !== source)) return true
				if (source === 'me') {
					if (!Object.hasOwn(memo.items, item)) return true
					delete memo.items[item]
				} else if (actor === 'me') {
					if (item in memo.items) return true
					memo.items[item] = ''
				}
				change.witnesses = [...new Set([...change.witnesses, source, actor])]
			}
			const privateThought =
				change.kind === 'plan' || change.kind === 'inference'
			const witnesses = privateThought
				? [change.actor]
				: change.witnesses.filter(
						(id) =>
							id === change.actor ||
							(audience.includes(change.actor) && audience.includes(id)),
					)
			if (!witnesses.includes(change.actor)) witnesses.push(change.actor)
			const entry = {
				...change,
				witnesses,
				beat,
				chapterId,
				...(current?.private ? { private: true as const } : {}),
			}
			let fact: string | undefined
			if (
				witnesses.includes('me') &&
				!['plan', 'inference'].includes(change.kind)
			) {
				fact = factText(entry, (id) =>
					id === 'me' ? t('我') : (knownName(state, id, beat) ?? t('对方')),
				)
				remember(memo.facts, fact)
			}
			commit(entry, (saved) => {
				if (fact) remember(saved.facts, fact)
				if (change.kind === 'transfer') {
					if (change.actor === 'me') saved.items[change.text] = ''
					else if (change.source === 'me') delete saved.items[change.text]
				}
			})
			// 只有结算成功且玩家亲见的解决事件，才可代替本轮缺少的 #完。
			if (
				change.kind === 'resolved' &&
				change.witnesses.includes('me') &&
				witnesses.includes('me')
			)
				return { type: 'ending', text: change.text, witnesses }
			return true
		}
		default:
			return false
	}
}

const headOf = (assetId: string) => assetId.split('/')[0]
const spriteOf = (assetId: string, slot: StageSlot) => ({
	assetId,
	position: slot,
	transform: { x: slotX[slot], y: 540, scaleX: 1, scaleY: 1, rotation: 0 },
	layer: Object.keys(slotX).indexOf(slot),
})
const slots = Object.keys(slotX) as StageSlot[]
const seats: Record<number, number[]> = { 1: [480], 2: [310, 650] }

export function onStage(stage: StageState) {
	return slots.flatMap((slot) => {
		const sprite = stage.sprites[slot]
		return sprite
			? [{ ...sprite, slot, characterId: headOf(sprite.assetId) }]
			: []
	})
}

/** 让某人进场：已经在台上就换脸，满了就请最早说完话的人让位。 */
export function enter(
	stage: StageState,
	assetId: string,
	keep: ReadonlySet<string>,
	recent: readonly string[],
) {
	const cast = onStage(stage)
	const here = cast.find((c) => c.characterId === headOf(assetId))
	if (here) return
	const free = (['center', 'right', 'left'] as const).find(
		(slot) => !stage.sprites[slot],
	)
	const slot =
		free ??
		[...cast]
			.filter((c) => !keep.has(c.characterId))
			.sort(
				(a, b) =>
					recent.lastIndexOf(a.characterId) - recent.lastIndexOf(b.characterId),
			)[0]?.slot
	if (slot) stage.sprites[slot] = spriteOf(assetId, slot)
}

export function leave(stage: StageState, characterId: string) {
	for (const c of onStage(stage))
		if (c.characterId === characterId) delete stage.sprites[c.slot]
}

/**
 * 画出来的舞台：玩家自己上不上台由开关决定；岔开以后按人数匀开站位，
 * 照原作时保持剧本排好的位置。
 */
export function staged(
	stage: StageState,
	me: { characterId?: string; portrait?: string; visible: boolean },
	arranged: boolean,
): StageState {
	const next = structuredClone(stage)
	const { characterId, portrait, visible } = me
	if (characterId && !visible) leave(next, characterId)
	if (characterId && visible && portrait && onStage(next).length)
		enter(next, portrait, new Set(onStage(next).map((c) => c.characterId)), [])
	const cast = onStage(next)
	const places = seats[cast.length]
	if (places && (arranged || (characterId && !visible)))
		for (const [i, c] of cast.entries()) {
			const sprite = next.sprites[c.slot]
			if (sprite) sprite.transform.x = places[i]
		}
	return next
}

/** 岔开以来的台词和眼下的情形，交给模型接着演。 */
export function told(
	{ role, state }: Run,
	nameOf: (characterId: string) => string,
) {
	const { where, self, goal, facts, items, people } = state.memo
	const names = new Map<string, string>()
	const called: StoryNow['called'] = []
	function rememberName(b: Beat, id: string, name: string) {
		names.set(id, name)
		if (b.audience)
			called.push({ id, name, audience: b.audience, private: b.private })
	}
	for (const b of state.beats) {
		if (
			!b.me &&
			b.characterId &&
			b.name &&
			!names.has(b.characterId) &&
			!b.revealed?.[b.characterId]
		)
			rememberName(b, b.characterId, beatLabel(b) ?? b.name)
		if (b.revealed)
			for (const [id, name] of Object.entries(b.revealed))
				rememberName(b, id, name)
	}
	const cast = present(state)
		.filter((id) => id !== role.characterId)
		.map((id) => ({ id, name: names.get(id) ?? nameOf(id) }))
	const events = state.events ?? []
	const open = openCommitments(events)
	const owners = new Map<string, StoryOccurrence>()
	for (const e of events)
		if (['gain', 'lose', 'transfer'].includes(e.kind)) owners.set(e.text, e)
	return {
		beats: state.beats
			.slice(-90)
			.map(
				({
					me,
					characterId,
					name,
					text,
					audience,
					inner,
					private: isPrivate,
				}) => ({
					me,
					characterId,
					name,
					text,
					audience,
					private: inner || isPrivate,
				}),
			),
		now: {
			...(where ? { where } : {}),
			...(self ? { self } : {}),
			...(goal ? { goal } : {}),
			cast,
			...(state.stage.background
				? { background: state.stage.background.assetId }
				: {}),
			facts: facts.slice(-120),
			items: Object.keys(items),
			events: events.filter(
				(e, i) =>
					i >= events.length - 100 ||
					owners.get(e.text) === e ||
					['ending', 'resolved'].includes(e.kind) ||
					open.has(e.id),
			),
			people: Object.entries(people).map(([id, { relation, view }]) => ({
				id,
				name: names.get(id) ?? nameOf(id),
				relation,
				view,
			})),
			called,
		},
	}
}
