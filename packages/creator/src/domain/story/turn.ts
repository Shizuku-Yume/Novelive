import {
	replacesCommitment,
	type StoryBeat,
	type StoryNow,
	type StoryRole,
	type StoryStep,
} from '../../contract/story'
import {
	introduce,
	parseStoryLine,
	recall,
	type StoryVocabulary,
} from './parse'
import { dueActors, perspective, replayPrefix } from './perspective'
import { storyMessages, turnPrompt } from './prompt'
import { checkedStream, checkStep, checkText, type StoryAsk } from './review'

interface Turn {
	role: StoryRole
	vocabulary: StoryVocabulary
	beats: StoryBeat[]
	prefix?: StoryBeat[]
	action?: { input: string; recipient?: string }
	now: StoryNow
	opening?: string
	language: string
	pressure?: string
	style?: string
	incoming?: readonly string[]
	emit: (step: StoryStep) => void
	ask: StoryAsk
}

/** Keep model contexts separate even when an actor walks back into the room. */
export async function performTurn({
	role,
	vocabulary,
	beats,
	prefix = [],
	action,
	now,
	opening,
	language,
	pressure,
	style,
	incoming,
	emit,
	ask,
}: Turn) {
	const cast = now.cast.flatMap((c) =>
		c.id === role.characterId ? [] : [c.id],
	)
	const previous = beats.at(-1 - prefix.length)
	// 旧存档的显式发言才有听众；等待和翻章不是上一句的续篇。
	const input = action
		? action.input
		: !opening && previous?.me
			? previous.text
			: ''
	const recipient = action
		? action.recipient
		: input && previous?.private
			? previous.audience?.find((id) => id !== 'me')
			: undefined
	const whisper = Boolean(recipient)
	const actors = cast.filter((id) => !recipient || id === recipient)
	const introduced: StoryNow['called'] = []
	// 私下报的名字不能带进旁人的请求。同一份原作词表也不能记住另一条线的相遇。
	function forAudience(ids: string[], arrivals: readonly string[] = []) {
		const available = new Set([...ids, ...arrivals])
		if (role.characterId) available.add(role.characterId)
		const cast = vocabulary.cast.map((c) => ({ ...c }))
		const returning = new Set<string>()
		const v: StoryVocabulary = { ...vocabulary, cast, available, returning }
		const shared = (audience: string[]) =>
			ids.every((id) => audience.includes(id))
		for (const { id, name, private: hidden } of now.called) {
			if (hidden) continue
			returning.add(id)
			if (!id.startsWith('guest-') || cast.some((c) => c.id === id)) continue
			cast.push({
				id,
				name,
				alias: name,
				handle: `P${cast.length + 1}`,
				faces: [],
				portrait: false,
			})
		}
		recall(
			v,
			now.called.filter((c) => (!c.private || whisper) && shared(c.audience)),
		)
		recall(
			v,
			introduced.filter((c) => shared(c.audience)),
		)
		return v
	}
	function reviewOf(v: StoryVocabulary, scope: ReturnType<typeof perspective>) {
		const cast = v.cast.filter(
			(c) =>
				c.id !== v.me.id && (v.available?.has(c.id) || v.returning?.has(c.id)),
		)
		return {
			ask,
			cast,
			known: new Set(cast.flatMap((c) => (c.alias ? [c.alias] : []))),
			heard: [
				...scope.beats.map((b) => b.text),
				...scope.events.map((e) => e.text),
			],
		}
	}
	function play(
		v: StoryVocabulary,
		system: string,
		messages: Parameters<StoryAsk>[1],
		accept: Parameters<typeof checkedStream<StoryStep>>[1],
		recordsOnly = false,
	) {
		return checkedStream<StoryStep>(
			(push) =>
				ask(system, messages, (line) => {
					if (recordsOnly && !line.trim().startsWith('#')) return
					for (const step of parseStoryLine(line, v)) push(step)
				}),
			accept,
		)
	}
	const v = forAudience(actors, whisper ? [] : incoming)
	const history = now.events ?? []
	const staged: StoryStep[] = []
	const said: (StoryBeat & { audience: string[] })[] = []
	const records = new Set<string>()
	const pending: StoryStep[] = []
	const offstage: StoryStep[] = []
	const repeated = replayPrefix(prefix)
	const scope = perspective(v, beats, now, actors, false, prefix.length)
	const original = reviewOf(v, scope)
	let live = { ids: actors, v, review: original }
	// @show、@hide 和说话人都影响这一句的实际听众。只在句子通过后才提交新范围。
	function audienceFor(speaker?: string) {
		if (whisper || (!staged.length && (!speaker || live.ids.includes(speaker))))
			return live
		const here = new Set(live.ids)
		for (const step of staged) {
			if (step.type === 'show' && step.characterId !== role.characterId)
				here.add(step.characterId)
			if (step.type === 'hide') here.delete(step.characterId)
		}
		if (speaker) here.add(speaker)
		if (here.size === live.ids.length && live.ids.every((id) => here.has(id)))
			return live
		const ids = [...here]
		const next = forAudience(ids, incoming)
		return {
			ids,
			v: next,
			review: reviewOf(
				next,
				perspective(next, beats, now, ids, false, prefix.length),
			),
		}
	}
	// 记录可能晚于退场。与结算一样，从本轮（含断线前缀）倒找当事人同场的最后一句。
	function eventReview(step: Extract<StoryStep, { type: 'event' }>) {
		const { actor, source, witnesses, kind } = step
		let audience = live.ids
		for (let i = said.length - 1; i >= -prefix.length; i--) {
			const ids = i < 0 ? beats.at(i)?.audience : said[i].audience
			if (
				ids &&
				(actor === 'me' || ids.includes(actor)) &&
				(!source || source === 'me' || ids.includes(source))
			) {
				audience = ids
				break
			}
		}
		const readers = new Set([actor])
		if (kind !== 'plan' && kind !== 'inference') {
			if (source) readers.add(source)
			for (const id of witnesses) if (audience.includes(id)) readers.add(id)
		}
		readers.delete('me')
		if (
			readers.size === live.ids.length &&
			live.ids.every((id) => readers.has(id)) &&
			actors.every((id) => readers.has(id))
		)
			return live.review
		const ids = [...readers]
		const next = forAudience(ids, [...actors, ...(incoming ?? [])])
		const review = reviewOf(
			next,
			perspective(next, beats, now, ids, false, prefix.length),
		)
		// 自报新称呼不会让原本公开的称呼变成秘密。
		for (const c of vocabulary.cast)
			if (c.alias && next.available?.has(c.id)) review.known.add(c.alias)
		return review
	}
	function publish(step: StoryStep) {
		if (step.type === 'say') {
			// The first accepted line is the save boundary. A later disconnect
			// resumes after that line, not after a second roll of a companion's action.
			if (!said.length) for (const outcome of offstage) emit(outcome)
			const speaker = live.review.cast.find((c) => c.id === step.characterId)
			const previous = speaker?.alias
			introduce(live.v, step)
			if (speaker?.alias && previous !== speaker.alias)
				introduced.push({
					id: speaker.id,
					name: speaker.alias,
					audience: live.ids,
				})
			// 只在本轮内部保留听众；发给客户端的显式 audience 表示私语。
			said.push({ ...step, audience: live.ids })
		} else if (step.type === 'event' && history.some((e) => e.id === step.id))
			return
		emit(step)
	}
	const advances = !prefix.length && Boolean(opening || input)
	for (const [id, due] of dueActors(now, advances)) {
		const v = forAudience([id])
		const scope = perspective(v, beats, now, [id], true)
		const review = reviewOf(v, scope)
		await play(
			v,
			turnPrompt({
				vocabulary: v,
				actors: [id],
				language,
				style,
				mode: 'away',
			}),
			[{ role: 'user', content: scope.notes.join('\n') }],
			(step) => {
				if (
					step.type === 'event' &&
					step.actor === id &&
					['kept', 'missed', 'refused'].includes(step.kind) &&
					due.some((e) => e.id === step.replaces) &&
					!offstage.some(
						(e) =>
							e.type === 'event' &&
							(e.id === step.id || e.replaces === step.replaces),
					)
				)
					return checkStep(review, step, () =>
						offstage.push({ ...step, witnesses: [id] }),
					)
			},
		)
	}
	// Actors with additional evidence can act on it, but their private prompt
	// must never be reused to generate another person's speech or player choices.
	const solos = new Set<string>()
	if (!prefix.length)
		for (const id of actors) {
			const arrival = beats.findLastIndex((b) => !b.audience?.includes(id))
			const returned =
				arrival >= 0 && !beats.slice(arrival + 1, -1).some((b) => b.me)
			const addressed =
				input &&
				(whisper ||
					(actors.length === 1 &&
						input.includes(now.cast.find((c) => c.id === id)?.name ?? id)))
			if (!returned && !addressed) continue
			const hidden = history.some(
				(e) =>
					e.actor === id &&
					!e.witnesses.includes('me') &&
					(['kept', 'missed', 'refused'].includes(e.kind) ||
						(addressed &&
							e.kind === 'plan' &&
							!history.some((other) => other.replaces === e.id))),
			)
			if (!hidden) continue
			const v = forAudience([id])
			const scope = perspective(v, beats, now, [id], true)
			const messages = storyMessages(
				{ name: '我' },
				scope.beats,
				scope.now,
				undefined,
				scope.notes,
			)
			await play(
				v,
				turnPrompt({
					vocabulary: v,
					actors: [id],
					language,
					style,
					heard: scope.beats,
					mode: 'solo',
				}),
				messages,
				(step) => {
					if (step.type === 'say' && step.characterId === id && !solos.has(id))
						return checkStep(live.review, step, () => {
							solos.add(id)
							if (whisper) step.audience = ['me', id]
							publish(step)
						})
				},
			)
		}
	const restricted = whisper || scope.restricted
	if (!restricted) v.guests = new Map()
	let finalCast: Extract<StoryStep, { type: 'present' }> | undefined
	const allowed = new Set(actors)
	let arrival: string | undefined
	const messages = storyMessages(
		{ name: '我' },
		scope.beats,
		scope.now,
		opening,
		scope.notes,
	)
	if (prefix.length)
		messages[messages.length - 1].content +=
			'\n前面的正文玩家已经看过。从下一句继续，不重复执行动作或重述台词。'
	if (scope.checks.length)
		messages[messages.length - 1].content += `
正文演完，以下每个编号必须分别交代，不能省略。对照前文与本轮实际结果：约定的条件已满足且对应行动已完成，哪怕由双方配合完成，也算原承诺人履约（kept）；明确未赶上用 missed、拒绝用 refused、双方另定条件用 promise。不因整件事还没结束而漏记已完成的约定。照下列格式填类别、实际亲历者和结果；条件未满足或结果不明的那条只写「#核 原编号|待定」，不编造结果。
${scope.checks.join('\n')}`
	const system = turnPrompt({
		vocabulary: v,
		actors,
		language,
		mode: whisper ? 'private' : undefined,
		style,
		heard: scope.beats,
		incoming,
		deferSpeech: restricted,
		pressure,
	})
	// 应约者可以只在旁白中登场。必须在已演出的这一轮同场，不能凭 #在 或预告结算。
	function witnessedReturn(step: Extract<StoryStep, { type: 'event' }>) {
		return (
			step.replaces &&
			scope.events.some((e) => replacesCommitment(e, step)) &&
			(said.some((b) => b.audience.includes(step.actor)) ||
				prefix.some((b) => b.audience?.includes(step.actor)))
		)
	}
	function accept(step: StoryStep) {
		if (step.type === 'say') {
			if (
				restricted &&
				step.name &&
				(!step.characterId || !allowed.has(step.characterId))
			) {
				if (!whisper && step.characterId) arrival ??= step.characterId
				return
			}
			if (
				repeated(step, false) ||
				(step.characterId && solos.has(step.characterId))
			) {
				staged.length = 0
				return
			}
			const audience = audienceFor(step.characterId)
			return checkStep(audience.review, step, () => {
				// 断线前看过的是修好的句子，重连时模型可能再次给出原稿。
				if (repeated(step)) {
					staged.length = 0
					return
				}
				live = audience
				if (whisper) step.audience = ['me', ...actors]
				for (const direction of staged) publish(direction)
				staged.length = 0
				publish(step)
			})
		} else if (
			['bg', 'cg', 'show', 'hide', 'face', 'act'].includes(step.type)
		) {
			if (
				!whisper ||
				('characterId' in step && actors.includes(step.characterId))
			)
				staged.push(step)
		} else {
			if (step.type === 'present') {
				finalCast = whisper
					? {
							type: 'present',
							characterIds: cast.filter(
								(id) => id !== recipient || step.characterIds.includes(id),
							),
						}
					: step
				return
			}
			if (
				step.type === 'attitude' &&
				!actors.includes(step.characterId) &&
				!said.some((b) => b.characterId === step.characterId)
			)
				return
			if (step.type === 'event') {
				if (
					step.actor !== 'me' &&
					!actors.includes(step.actor) &&
					!said.some((b) => b.characterId === step.actor) &&
					!witnessedReturn(step)
				)
					return
				if (history.some((e) => e.id === step.id)) return
			}
			if (step.type === 'ending' && pending.some((s) => s.type === 'ending'))
				return
			const key =
				step.type === 'attitude'
					? `attitude:${step.characterId}`
					: step.type === 'event'
						? `event:${step.id}`
						: JSON.stringify(step)
			if (!records.has(key)) {
				records.add(key)
				// 事件要等正文演完才知道最终落在哪一句。选项和意向只给玩家。
				if (step.type === 'event') {
					pending.push(step)
					return
				}
				const review =
					step.type === 'choices' ||
					step.type === 'goal' ||
					step.type === 'self'
						? original
						: live.review
				return checkStep(review, step, () => pending.push(step))
			}
		}
	}
	await play(v, system, messages, accept)
	if (
		(said.length || pending.length || arrival || finalCast) &&
		!pending.some(
			(s) =>
				s.type === 'choices' ||
				s.type === 'ending' ||
				(s.type === 'event' &&
					s.kind === 'resolved' &&
					s.witnesses.includes('me')),
		)
	) {
		await play(
			v,
			system,
			[
				...messages,
				{
					role: 'assistant',
					content:
						[
							...said.map((b) => `${b.name ?? '旁白'}：${b.text}`),
							...pending.map((s) =>
								s.type === 'event' ? `#事 ${s.id} ${s.kind} ${s.text}` : s.type,
							),
						].join('\n') || '（没有新台词）',
				},
				{
					role: 'user',
					content: '只补齐尚未写出的 # 记录，包含 #可以。不要重复正文。',
				},
			],
			accept,
			true,
		)
	}
	// 来人不能从刚才的请求说话。若只有他的台词，用自己的亲历重演；其余时候先登场，下一轮再说。
	if (arrival && !said.length && !prefix.length) {
		const id = arrival
		const v = forAudience([id])
		const own = perspective(v, beats, now, [id], true)
		const audience = audienceFor(id)
		await play(
			v,
			turnPrompt({
				vocabulary: v,
				actors: [id],
				language,
				style,
				mode: 'solo',
				heard: own.beats,
			}),
			storyMessages({ name: '我' }, own.beats, own.now, undefined, own.notes),
			(step) => {
				if (!said.length && step.type === 'say' && step.characterId === id)
					return checkStep(audience.review, step, () => {
						live = audience
						for (const direction of staged) publish(direction)
						staged.length = 0
						publish(step)
					})
			},
		)
	}
	if (!said.length && !prefix.length) throw new Error('没有收到可演出的正文。')
	for (const step of pending) {
		if (step.type !== 'event') continue
		const fix = checkText(eventReview(step), step.text, step)
		if (fix) step.text = await fix()
	}
	for (const step of pending) publish(step)
	for (const step of staged) publish(step)
	if (finalCast) publish(finalCast)
}
