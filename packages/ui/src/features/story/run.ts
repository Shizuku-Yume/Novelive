import type { StoryAnchor, StoryRole } from '@novelive/creator/contract'
import type { StageSlot, StageState } from '@novelive/player/contract'
import { emptyStage, slotX } from '@novelive/player/stage'

/** 故事记住的事：只在变了的那一句存一份。 */
export interface Memo {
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
	state.beats.push({
		...beat,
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
export function rewind({ role, state }: Run, index: number): Run {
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
			beats,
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

const pairs = (text: string) => {
	const plain = text.replace(/[\p{P}\s]/gu, '')
	return new Set(
		Array.from({ length: plain.length - 1 }, (_, i) => plain.slice(i, i + 2)),
	)
}

/** 记一件新发生的事；模型换个说法重提旧事时，用新的说法替掉旧的。 */
export function remember(facts: string[], fact: string) {
	const next = pairs(fact)
	const again = facts.findIndex((old) => {
		const known = pairs(old)
		const shared = [...next].filter((p) => known.has(p)).length
		return shared >= Math.min(known.size, next.size) * 0.7
	})
	if (again < 0) facts.push(fact)
	else if (fact.length > facts[again].length) facts[again] = fact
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
	const { where, self, facts, items, people } = state.memo
	return {
		beats: state.beats
			.slice(state.divergedAt ?? state.beats.length)
			.slice(-90)
			.map(({ me, name, text }) => ({
				...(me ? { me } : {}),
				...(name ? { name } : {}),
				text,
			})),
		now: {
			...(where ? { where } : {}),
			...(self ? { self } : {}),
			cast: onStage(state.stage)
				.filter((c) => c.characterId !== role.characterId)
				.map((c) => ({ id: c.characterId, name: nameOf(c.characterId) })),
			...(state.stage.background
				? { background: state.stage.background.assetId }
				: {}),
			// 台词只带最近几十句，更早的约定和暗号全靠这里记着。
			facts: facts.slice(-120),
			items: Object.keys(items),
			people: Object.entries(people).map(([id, { relation, view }]) => ({
				name: nameOf(id),
				relation,
				view,
			})),
			called: [
				...new Map(
					state.beats.flatMap(({ characterId, name }) =>
						characterId && name ? [[characterId, name] as const] : [],
					),
				).values(),
			],
		},
	}
}
