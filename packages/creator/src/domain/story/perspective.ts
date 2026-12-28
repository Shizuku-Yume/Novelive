import {
	openCommitments,
	type StoryBeat,
	type StoryNow,
	type StoryOccurrence,
} from '../../contract/story'
import type { StoryVocabulary } from './parse'

/** No model sees the journal. Materialize only evidence accessible to every speaker
 * in this request. The actor's own plans never go into narration or suggestions. */
export function perspective(
	v: StoryVocabulary,
	beats: readonly StoryBeat[],
	now: StoryNow,
	actors: readonly string[],
	solo = false,
	prefixLength = 0,
) {
	const viewers = solo ? actors : ['me', ...actors]
	const shared = (audience: readonly string[] | undefined) =>
		viewers.every((id) => audience?.includes(id))
	const person = (id: string) => v.cast.find((c) => c.id === id)
	const token = (id: string) =>
		id === 'me' ? 'me' : (person(id)?.handle ?? '某人')
	const scope = new Set(actors)
	// 新章预告的人还没登场，不能仅凭预告把上一章的旧约带进开场。
	const chapterId = now.events?.at(-1)?.chapterId
	const events = (now.events ?? []).filter(
		(e) =>
			e.kind !== 'chapter' &&
			(!e.private || actors.length > 0) &&
			shared(e.witnesses) &&
			(actors.length ||
				['ending', 'resolved', 'where', 'time'].includes(e.kind) ||
				((e.actor === 'me' ||
					(v.available?.has(e.actor) && e.chapterId === chapterId)) &&
					['promise', 'kept', 'missed', 'refused'].includes(e.kind))),
	)
	const known = new Set(events.map((e) => e.id))
	// 场外或私下的结果不能通过约定状态泄露给其他人。
	const open = openCommitments(events)
	const checks: string[] = []
	const notes = events.map((e) => {
		const speaker = token(e.actor)
		const pending = open.has(e.id)
		// 不让模型顺着可见编号递增，撞上另一组听众才知道的事件。
		if (!solo && pending && e.kind === 'promise')
			checks.push(`#事 result-${e.id}|类别|${speaker}|亲历者|-|${e.id}|结果`)
		return `${pending ? '待核对 ' : ''}${e.id} ${e.kind} ${speaker}${e.source ? ` ← ${token(e.source)}` : ''}${e.replaces && known.has(e.replaces) ? ` 取代 ${e.replaces}` : ''}：${e.text}`
	})
	// 旧档没有听众：只把当轮输入和已演出的前缀当作本场亲历，不倒推过去谁在场。
	const boundary = beats.length - prefixLength - 1
	const lines = beats
		.filter((b, i) => {
			if (!b.audience)
				return !solo && !b.private && (i > boundary || (i === boundary && b.me))
			if (!actors.length && b.private) return false
			return shared(b.audience)
		})
		.map((b) => ({
			me: b.me,
			characterId: b.characterId,
			private: b.private,
			name: b.characterId ? (person(b.characterId)?.alias ?? '某人') : b.name,
			text: b.text,
		}))
	const cast = now.cast
		.filter((c) => scope.has(c.id))
		.map((c) => ({
			id: token(c.id),
			name: person(c.id)?.alias ?? '某人',
		}))
	const state: StoryNow = { cast, called: [], facts: [], items: [], people: [] }
	if (!solo) {
		const journal = now.events ?? []
		const place = journal.findLast((e) => e.kind === 'where')
		if (!place?.private || (actors.length && shared(place.witnesses)))
			state.where = now.where
		state.background = Array.from(v.handles ?? []).find(
			([, id]) => id === now.background,
		)?.[0]
		if (!actors.length) {
			if (!journal.findLast((e) => e.kind === 'self')?.private)
				state.self = now.self
			if (!journal.findLast((e) => e.kind === 'goal')?.private)
				state.goal = now.goal
			state.items = now.items.filter(
				(item) =>
					!journal.findLast(
						(e) => e.text === item && ['gain', 'transfer'].includes(e.kind),
					)?.private,
			)
		}
	}
	if (actors.length === 1)
		state.people = now.people
			.filter((p) => p.id === actors[0])
			.map((p) => ({
				name: person(actors[0])?.alias ?? '对方',
				relation: p.relation,
				view: p.view,
			}))
	const restricted =
		lines.some((b) => b.private) ||
		events.some(
			(e) =>
				e.private ||
				[
					'rumor',
					'denial',
					'inference',
					'promise',
					'plan',
					'attitude',
				].includes(e.kind),
		) ||
		state.people.length > 0
	return { beats: lines, now: state, notes, checks, events, restricted }
}

/** Work off stage only when there is a live commitment and a time/action edge. */
export function dueActors(now: StoryNow, action: boolean) {
	if (!action) return []
	const events = now.events ?? []
	const present = new Set(now.cast.map((c) => c.id))
	const due = new Map<string, StoryOccurrence[]>()
	for (const e of openCommitments(events).values()) {
		if (e.actor === 'me' || present.has(e.actor)) continue
		const list = due.get(e.actor) ?? []
		list.push(e)
		due.set(e.actor, list)
	}
	return [...due]
}

/** Only actual repeated speech consumes a resume prefix; stage directions are
 * buffered with their line so replay cannot award an item or a score twice. */
export function replayPrefix(prefix: readonly StoryBeat[]) {
	let remaining = prefix
	return (beat: StoryBeat, final = true) => {
		const index = remaining.findIndex(
			(b) =>
				b.text === beat.text &&
				(b.characterId && beat.characterId
					? b.characterId === beat.characterId
					: b.name === beat.name),
		)
		if (index < 0) {
			if (final) remaining = []
			return false
		}
		remaining = remaining.slice(index + 1)
		return true
	}
}
