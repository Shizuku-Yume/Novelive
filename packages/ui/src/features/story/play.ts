import {
	type CommandInput,
	type StoryRun,
	type StoryStep,
	type StoryWorld,
	storyRunPreview,
} from '@novelive/creator/contract'
import { direct } from '@novelive/format/playback'
import type {
	CompiledAction,
	CompiledScene,
	TextLine,
} from '@novelive/format/script'
import type { StageState } from '@novelive/player/contract'
import { scoped } from '../../i18n'
import { api, type StoryWork } from './api'
import { disclosed, publicName } from './disclosure'
import {
	applyStoryEvent,
	beatLabel,
	type Cursor,
	enter,
	knownName,
	leave,
	onStage,
	type Run,
	record,
	rewind,
	type StoryEnding,
	told,
} from './run'

const t = scoped('story')

export type Note =
	| { kind: 'warmer' | 'colder'; characterId: string }
	| { kind: 'gain' | 'lose'; name: string }
	| { kind: 'picture' }

export interface Gesture {
	characterId: string
	motion: 'shake' | 'jump' | 'nod'
}

interface PlayOptions {
	work: StoryWork
	world: StoryWorld
	run: Run
	changed: () => void
	show: (
		stage: StageState,
		actions: CompiledAction[],
		gestures: Gesture[],
	) => void
	note: (note: Note) => void
	/** 新画好的插图，之后按编号就能取到。 */
	picture: (asset: StoryWorld['assets'][number]) => void
	failed: (error: unknown) => void
}

const textOf = (line: TextLine) =>
	line.content
		.map((node) => (node.type === 'text' ? node.text : ''))
		.join('')
		.trim()

const fade = (
	name: 'bg' | 'show' | 'hide' | 'face',
	assetId?: string,
): CompiledAction =>
	({
		type: 'action',
		line: 0,
		col: 1,
		name,
		args: { transition: 'dissolve', duration: name === 'bg' ? 0.7 : 0.35 },
		assets: assetId ? [{ id: assetId }] : [],
	}) as CompiledAction

interface View {
	lines: Record<string, string>
	done: boolean
	waiting?: () => void
}

/**
 * 一条线的演出：没岔开时照剧本往下播，轮到玩家开口就停；
 * 玩家另有打算时从那一句岔开，之后由模型一轮一轮接着演。
 */
export class Play {
	run: Run
	/** 等玩家说话或行动。 */
	turn = false
	/** 模型正在写，而写好的都已经看完。 */
	waiting = false
	busy = false
	/** 每个人眼下该是什么表情。 */
	private readonly moods = new Map<string, string>()
	private readonly sketched = new Set<string>()
	private sketching = Promise.resolve()
	/** 正在画什么；没在画时是空的。 */
	painting = ''
	error: unknown
	/** 原作播完了。 */
	finished = false
	private queue: StoryStep[] = []
	private views = new Map<string, View>()
	private chapters = new Map<string, Promise<CompiledScene[]>>()
	private request?: { cancel(): void }
	private quiet = 0
	private passed?: string
	private closed = false
	private stepping = false
	private generation = 0
	private dirty = false
	private saving: Promise<void> = Promise.resolve()

	constructor(private readonly o: PlayOptions) {
		this.run = o.run
	}

	private get state() {
		return this.run.state
	}
	get current() {
		return this.state.beats.at(-1)
	}
	get diverged() {
		return this.state.anchor !== undefined
	}
	/** 后面还有的那一章；本章的大事有了结局时直接摆出来，平时在侧栏里。 */
	get nextChapter() {
		if (this.state.routeFinished) return undefined
		const { chapters } = this.o.world
		return chapters[
			chapters.findIndex((c) => c.chapterId === this.state.chapterId) + 1
		]
	}
	get canFinishRoute() {
		const { chapterId, ending, events, beats, pending, routeFinished } =
			this.state
		if (
			this.closed ||
			!this.turn ||
			pending ||
			routeFinished ||
			!ending ||
			chapterId !== this.o.world.chapters.at(-1)?.chapterId
		)
			return false
		const event = events?.findLast((e) => e.kind === 'ending')
		return (
			event?.chapterId === chapterId &&
			event.beat === beats.length - 1 &&
			event.text === ending &&
			event.witnesses.includes('me')
		)
	}

	finishRoute() {
		if (!this.canFinishRoute) return
		this.state.routeFinished = true
		this.turn = false
		this.checkpoint()
		this.o.changed()
	}

	nameOf = (characterId: string) =>
		publicName(this.run, this.o.world.roles, characterId)
	get present() {
		return (
			this.state.memo.present ??
			onStage(this.state.stage).map((c) => c.characterId)
		).filter((id) => id !== this.run.role.characterId && id !== 'me')
	}
	relationOf(id: string) {
		return this.state.memo.people[id]
	}
	interrupted = false

	async start() {
		const atFork = this.state.from?.beats === this.state.beats.length
		if (atFork || this.state.beats.length || this.state.pending) {
			this.interrupted = !!this.state.pending
			this.turn =
				!this.state.routeFinished &&
				!this.interrupted &&
				(atFork || this.diverged || !!this.current?.me)
			this.draw()
			if (!this.turn) this.o.changed()
			return
		}
		await this.advance()
	}

	/** 点一下：下一句。 */
	async advance() {
		if (
			this.turn ||
			this.state.routeFinished ||
			this.closed ||
			this.stepping ||
			this.error ||
			this.interrupted
		)
			return
		const generation = this.generation
		this.putAway()
		this.stepping = true
		try {
			if (this.diverged) this.perform()
			else await this.follow(generation)
		} catch (error) {
			if (generation !== this.generation) return
			this.error = error
			this.o.changed()
		} finally {
			if (generation === this.generation) this.stepping = false
		}
	}

	/** 出错了，或者等不下去了：接着已经演出来的重新写。 */
	retry() {
		this.stop()
		if (this.state.pending) void this.ask()
		else void this.advance()
	}

	// —— 照原作 ——

	private load(chapterId: string) {
		let scenes = this.chapters.get(chapterId)
		if (!scenes) {
			scenes = api.chapter(this.o.work, chapterId)
			this.chapters.set(chapterId, scenes)
			scenes.catch(() => this.chapters.delete(chapterId))
		}
		return scenes
	}

	private view(chapterId: string, sceneId: string) {
		const key = `${chapterId}:${sceneId}`
		const known = this.views.get(key)
		if (known) return known
		const view: View = { lines: {}, done: false }
		this.views.set(key, view)
		const wake = () => {
			const { waiting } = view
			view.waiting = undefined
			waiting?.()
		}
		void api
			.view(
				{ ...this.o.work, role: this.run.role, chapterId, sceneId },
				(lineId, text) => {
					view.lines[lineId] = text
					wake()
				},
			)
			.then(
				(lines) => {
					view.lines = lines
				},
				// 改写不了就念原文，不挡着往下玩。
				(error) => {
					if (!this.closed) this.o.failed(error)
				},
			)
			.finally(() => {
				view.done = true
				wake()
			})
		return view
	}

	private following(chapterId: string, sceneId: string) {
		const flat = this.o.world.chapters.flatMap((c) =>
			c.scenes.map((s) => ({ chapterId: c.chapterId, sceneId: s.sceneId })),
		)
		return flat[
			flat.findIndex(
				(s) => s.chapterId === chapterId && s.sceneId === sceneId,
			) + 1
		]
	}

	private async follow(generation: number) {
		const { state } = this
		let stage = state.stage
		let position = state.cursor
		const actions: CompiledAction[] = []
		for (;;) {
			const { chapterId, sceneId, beat: index } = position
			const scenes = await this.load(chapterId)
			if (generation !== this.generation) return
			const at = scenes.findIndex((s) => s.scene.id === sceneId)
			const scene = scenes[at]
			if (!state.beats.length && !index)
				// 从半路开始时，先把前面的舞台布置好。
				stage = scenes
					.slice(0, at)
					.flatMap((s) => s.beats.flatMap((b) => b.actions))
					.reduce(direct, stage)
			const beat = scene?.beats[index]
			if (!beat) {
				const next = this.following(chapterId, sceneId)
				if (!next) {
					this.finished = true
					this.listen()
					return
				}
				position = { ...next, beat: 0 }
				if (next.chapterId !== chapterId) stage = { ...stage, cg: null }
				continue
			}
			const cursor: Cursor = { chapterId, sceneId, beat: index + 1 }
			const line = beat.line?.type === 'text' ? beat.line : undefined
			const text = line && textOf(line)
			const { characterId } = this.run.role
			const mine = !!line?.speaker && line.speaker === characterId
			if (line && text && !mine && line.kind === 'inner') {
				for (const action of beat.actions) stage = direct(stage, action)
				actions.push(...beat.actions)
				position = cursor
				continue
			}
			if (line && text && this.shouldStop(line, position)) {
				state.stage = stage
				state.chapterId = chapterId
				state.cursor = position
				this.dirty = true
				this.listen(actions)
				return
			}
			let spoken = text
			const narration =
				line && (line.kind === 'narration' || line.kind === 'caption')
			if (narration && line.id) {
				const view = this.view(chapterId, sceneId)
				while (
					!view.lines[line.id] &&
					!view.done &&
					generation === this.generation
				) {
					this.waiting = true
					this.o.changed()
					await new Promise<void>((resolve) => {
						view.waiting = resolve
					})
				}
				if (generation !== this.generation) return
				this.waiting = false
				spoken = view.lines[line.id] ?? text
				if (index > scene.beats.length / 2) {
					const next = this.following(chapterId, sceneId)
					if (next) this.view(next.chapterId, next.sceneId)
				}
			}
			for (const action of beat.actions) stage = direct(stage, action)
			actions.push(...beat.actions)
			position = cursor
			if (!spoken || !line) continue
			state.stage = stage
			state.chapterId = chapterId
			state.cursor = cursor
			state.memo.present = onStage(stage)
				.map((c) => c.characterId)
				.filter((id) => id !== characterId)
			if (!mine && line.speaker && !state.memo.present.includes(line.speaker))
				state.memo.present.push(line.speaker)
			this.quiet++
			const roles = this.o.world.roles
			let revealed = disclosed(
				roles,
				this.run,
				narration ? undefined : line.speaker,
				spoken,
			)
			// 只取画面中这个人已有、且眼前叙述实际使用的称呼，不从全书简介猜身份。
			if (narration) {
				for (const id of state.memo.present) {
					const role = roles.find((c) => c.characterId === id)
					if (!role || knownName(state, id)) continue
					const first = scene.beats.find(
						({ line }) =>
							line?.type === 'text' &&
							line.kind === 'dialogue' &&
							line.speaker === id,
					)?.line
					const label = first?.type === 'text' && first.alias
					if (
						label &&
						!/^P?\d+$/i.test(label) &&
						!role.name.includes(label) &&
						!label.includes(role.name) &&
						spoken.includes(label)
					) {
						revealed ??= {}
						revealed[id] = label
					}
				}
			}
			const id = line.speaker
			const alias =
				line.alias &&
				!/^P?\d+$/i.test(line.alias) &&
				!roles.some(
					(role) => role.characterId === id && line.alias?.includes(role.name),
				) &&
				line.alias
			record(state, {
				text: spoken,
				...(revealed ? { revealed } : {}),
				...(narration
					? {}
					: {
							characterId: line.speaker,
							name: id
								? (revealed?.[id] ??
									knownName(state, id) ??
									(mine ? this.run.role.name : alias || this.nameOf(id)))
								: alias || undefined,
							...(line.kind === 'inner' ? { inner: true as const } : {}),
							...(mine ? { me: true as const } : {}),
						}),
				cursor,
				...(line.id ? { lineId: line.id } : {}),
			})
			this.draw(actions)
			this.checkpoint()
			return
		}
	}

	/** 每一句自己的对白都先交给玩家决定。 */
	private shouldStop(line: TextLine, cursor: Cursor) {
		const last = this.current
		if (this.passed === `${cursor.chapterId}:${cursor.sceneId}:${cursor.beat}`)
			return false
		const { characterId } = this.run.role
		if (characterId && line.speaker === characterId && line.kind !== 'inner')
			return true
		if (!last || last.me) return false
		const asked = !!last.name && /[？?]$/.test(last.text)
		return asked ? this.quiet > (characterId ? 14 : 5) : this.quiet > 20
	}

	/** 剧本里我接下来的那一句；自己写的人物没有台词，就是继续听。 */
	async original() {
		const { chapterId, sceneId, beat } = this.state.cursor
		const scene = (await this.load(chapterId)).find(
			(s) => s.scene.id === sceneId,
		)
		const line = scene?.beats[beat]?.line
		return line?.type === 'text' &&
			line.speaker &&
			line.speaker === this.run.role.characterId
			? textOf(line)
			: undefined
	}

	keepOriginal() {
		const { cursor } = this.state
		this.passed = `${cursor.chapterId}:${cursor.sceneId}:${cursor.beat}`
		this.quiet = 0
		this.turn = false
		void this.advance()
	}

	// —— 岔开以后 ——

	/** 我说的话或做的事；空着就是先看看。 */
	say(text: string, recipient?: string, opening?: string) {
		const { state } = this
		if (this.closed || state.routeFinished) return
		if (recipient && !this.present.includes(recipient)) return
		this.stop()
		state.pending = {
			input: text,
			prefix: [],
			...(recipient ? { recipient } : {}),
			...(opening ? { opening } : {}),
		}
		this.putAway()
		if (!state.anchor) {
			state.anchor = {
				chapterId: state.cursor.chapterId,
				sceneId: state.cursor.sceneId,
			}
			state.divergedAt = state.beats.length
		}
		state.choices = []
		this.finished = false
		this.turn = false
		if (text) {
			record(state, {
				me: true,
				...(this.run.role.characterId
					? { characterId: this.run.role.characterId }
					: {}),
				name: this.run.role.name,
				text,
				...(recipient
					? { audience: ['me', recipient], private: true as const }
					: {}),
			})
			this.draw()
		}
		this.checkpoint()
		void this.ask()
	}

	/** 锚在下一句还没播的台词上；整场都播完了就没有。 */
	private async anchorLine(generation: number) {
		const { anchor, cursor } = this.state
		if (!anchor || anchor.lineId) return
		const scene = (await this.load(cursor.chapterId)).find(
			(s) => s.scene.id === cursor.sceneId,
		)
		const next = scene?.beats
			.slice(cursor.beat)
			.find((b) => b.line?.type === 'text')?.line
		if (next?.id && generation === this.generation) anchor.lineId = next.id
	}

	enterNextChapter() {
		const next = this.nextChapter
		if (!next) return
		this.state.chapterId = next.chapterId
		this.state.ending = undefined
		const title = next.title
		applyStoryEvent(this.state, { type: 'chapter', text: title }, this.run.role)
		this.say('', undefined, title)
	}

	private async ask() {
		const { state, generation } = this
		const { pending, anchor } = state
		if (!pending || !anchor) return
		this.busy = this.waiting = true
		this.o.changed()
		try {
			await this.anchorLine(generation)
			if (generation !== this.generation) return
			const { prefix, opening } = pending
			let first = true
			const call = api.turn(
				{
					...this.o.work,
					role: this.run.role,
					anchor,
					chapterId: state.chapterId,
					...told(this.run, this.nameOf),
					action: { input: pending.input, recipient: pending.recipient },
					...(prefix.length
						? { prefix: [...prefix] }
						: opening
							? { opening }
							: {}),
				},
				(step) => {
					if (generation !== this.generation) return
					this.queue.push(step)
					if (step.type === 'say' && (first || this.waiting)) {
						first = false
						this.perform()
					}
				},
			)
			this.request = call
			await call.promise
			if (generation !== this.generation) return
			this.request = undefined
			this.busy = false
			if (first || !this.queue.length || this.waiting) this.perform()
			else this.o.changed()
		} catch (error) {
			if (generation !== this.generation) return
			this.stop()
			this.interrupted = true
			this.error = error
			this.o.changed()
		}
	}

	/** 演到下一句台词为止；这一轮写完、也看完了，就轮到我。 */
	private perform() {
		const { state } = this
		const actions: CompiledAction[] = []
		const gestures: Gesture[] = []
		// 没等到下一句或整轮收尾，舞台与记事都留在刚读过的那一句。
		if (this.busy && !this.queue.some((step) => step.type === 'say')) {
			this.waiting = true
			this.o.changed()
			return
		}
		let ending: StoryEnding | undefined
		for (;;) {
			const step = this.queue.shift()
			if (!step) break
			if (step.type === 'say') {
				this.waiting = false
				if (step.characterId) this.arrive(step.characterId, actions)
				applyStoryEvent(state, step, this.run.role)
				const revealed = disclosed(
					this.o.world.roles,
					this.run,
					step.characterId,
					step.text,
				)
				const { type: _, ...prefix } = step
				if (revealed && step.characterId)
					prefix.name = revealed[step.characterId]
				record(state, revealed ? { ...prefix, revealed } : prefix)
				state.pending?.prefix.push(prefix)
				this.draw(actions, gestures)
				this.checkpoint()
				return
			}
			if (step.type === 'ending') ending = step
			else {
				const inferred = this.apply(step, actions, gestures)
				ending ??= inferred
			}
		}
		if (ending) this.apply(ending, actions, gestures)
		this.waiting = false
		delete state.pending
		this.dirty = true
		// 轮到我之前的变化记在最后一句上，回头时才接得上。
		const last = this.current
		if (last) {
			last.stage = structuredClone(state.stage)
			last.memo = structuredClone(state.memo)
			last.eventCount = state.events?.length ?? 0
		}
		this.listen(actions)
	}

	/** 在台上的人说话时一定看得见他。 */
	private arrive(characterId: string, actions: CompiledAction[]) {
		const before = onStage(this.state.stage).length
		const portrait = this.portraitOf(characterId)
		if (!portrait) return
		enter(
			this.state.stage,
			portrait,
			new Set([characterId, this.run.role.characterId ?? '']),
			this.state.beats.slice(-24).flatMap((b) => b.characterId ?? []),
		)
		if (onStage(this.state.stage).length !== before)
			actions.push(fade('show', portrait))
	}

	/** 某人的立绘：沿用台上那套造型，否则用第一套的常态。 */
	portraitOf(characterId: string, face = 'neutral') {
		const current = onStage(this.state.stage).find(
			(c) => c.characterId === characterId,
		)?.assetId
		const looks = this.o.world.assets.filter(
			(a) => a.kind !== 'cg' && a.id.startsWith(`${characterId}/`),
		)
		const outfit =
			current?.split('/')[1] ??
			looks.find((a) => a.id.endsWith('/neutral'))?.id.split('/')[1]
		return (
			looks.find((a) => a.id === `${characterId}/${outfit}/${face}`)?.id ??
			(current || looks.find((a) => a.id.endsWith('/neutral'))?.id)
		)
	}

	/** 补画的人缺这副表情时先用常态，同时照他的立绘画一张，画好自动换上。 */
	private expression(characterId: string, face: string) {
		this.moods.set(characterId, face)
		const id = `${characterId}/story/${face}`
		const { assets } = this.o.world
		const neutral = `${characterId}/story/neutral`
		if (!assets.some((a) => a.id === neutral))
			return this.portraitOf(characterId, face)
		if (assets.some((a) => a.id === id)) return id
		if (!this.sketched.has(id)) {
			this.sketched.add(id)
			const run = this.run
			this.sketching = this.sketching.then(() => {
				if (this.run === run) return this.sketchFace(characterId, face)
			})
		}
		return neutral
	}

	private async sketchFace(characterId: string, face: string) {
		if (this.closed) return
		const { run } = this
		try {
			const picture = await api.paint({
				...this.o.work,
				target: { kind: 'face', characterId, face },
				role: run.role,
				beats: [],
				now: told(run, this.nameOf).now,
				looks: [],
			})
			if (this.closed || this.run !== run) return
			this.o.world.assets.push(picture)
			this.o.picture(picture)
			const { stage } = this.state
			const here = onStage(stage).find((c) => c.characterId === characterId)
			const sprite = here && stage.sprites[here.slot]
			if (this.closed || !sprite || this.moods.get(characterId) !== face) return
			sprite.assetId = picture.id
			this.draw([fade('face', picture.id)])
			this.checkpoint()
		} catch (error) {
			// 少一副表情不影响往下玩，常态立绘照用，这次不再重画。
			console.warn('Story expression was not drawn', error)
		}
	}

	private apply(
		step: Exclude<StoryStep, { type: 'say' }>,
		actions: CompiledAction[],
		gestures: Gesture[],
	) {
		const { stage, memo } = this.state
		const score =
			step.type === 'attitude' ? (memo.people[step.characterId]?.score ?? 0) : 0
		const held =
			(step.type === 'gain' || step.type === 'lose') &&
			Object.hasOwn(memo.items, step.name)
		const applied = applyStoryEvent(this.state, step, this.run.role)
		if (typeof applied !== 'boolean') return applied
		if (applied) {
			if (step.type === 'attitude') {
				const { characterId } = step
				const change = (memo.people[characterId]?.score ?? 0) - score
				if (change)
					this.o.note({ kind: change > 0 ? 'warmer' : 'colder', characterId })
			} else if (
				(step.type === 'gain' || step.type === 'lose') &&
				held !== Object.hasOwn(memo.items, step.name)
			) {
				this.o.note({ kind: step.type, name: step.name })
			}
			return
		}
		switch (step.type) {
			case 'bg':
				if ((stage.background?.assetId ?? null) === step.assetId) return
				stage.background = step.assetId
					? { assetId: step.assetId, transition: null }
					: null
				stage.cg = null
				actions.unshift(fade('bg', step.assetId ?? undefined))
				return
			case 'cg':
				if (stage.cg === step.assetId) return
				stage.cg = step.assetId
				actions.unshift(fade('bg'))
				return
			case 'show':
				this.arrive(step.characterId, actions)
				return
			case 'hide':
				leave(stage, step.characterId)
				actions.push(fade('hide'))
				return
			case 'face': {
				const asset = this.expression(step.characterId, step.face)
				const here = onStage(stage).find(
					(c) => c.characterId === step.characterId,
				)
				const sprite = here && stage.sprites[here.slot]
				if (!asset || !sprite || sprite.assetId === asset) return
				sprite.assetId = asset
				actions.push(fade('face', asset))
				return
			}
			case 'act':
				gestures.push(step)
				return
			case 'present': {
				const stay = new Set([
					...step.characterIds,
					this.run.role.characterId ?? '',
				])
				for (const { characterId } of onStage(stage))
					if (!stay.has(characterId)) {
						leave(stage, characterId)
						actions.push(fade('hide'))
					}
				// 刚才被挤下台、其实还在场的人，有空位就回来。
				for (const characterId of step.characterIds)
					if (onStage(stage).length < 3) this.arrive(characterId, actions)
				return
			}
			case 'ending':
				this.state.ending = step.text
				return
			case 'choices':
				this.state.choices = [...new Set(step.choices)]
		}
	}

	// —— 插图 ——

	/** 走到了没有背景图的地方，先画地方。 */
	get placeless() {
		const { background, cg } = this.state.stage
		return this.diverged && !background && !cg
	}

	/** 正在说话、却还没有立绘的人。 */
	get faceless() {
		const beat = this.current
		if (!this.diverged || !beat?.name || beat.me) return undefined
		const { characterId } = beat
		const name = characterId
			? this.nameOf(characterId)
			: (beatLabel(beat) ?? beat.name)
		return characterId && this.portraitOf(characterId)
			? undefined
			: {
					kind: 'person' as const,
					name,
					...(characterId ? { characterId } : {}),
				}
	}

	/** 画下眼前这一幕、这个地方，或给一个人画立绘；画着的时候照样往下玩。 */
	async paint(target?: CommandInput<'story.paint'>['target']) {
		const { run } = this
		const { state } = run
		const beat = state.beats.at(-1)
		if (!beat || this.painting) return
		this.painting =
			target?.kind === 'person'
				? t('正在画{{name}}…', { name: target.name })
				: target
					? t('正在画这个地方…')
					: t('正在画这一幕…')
		this.o.changed()
		const me = run.role.characterId
		const portrait = me && this.portraitOf(me)
		const looks = onStage(state.stage).map((c) => c.assetId)
		try {
			const picture = await api.paint({
				...this.o.work,
				...(target ? { target } : {}),
				role: run.role,
				beats: state.beats
					.slice(target?.kind === 'person' ? -40 : -12)
					.map(({ me, name, text }) => ({
						...(me ? { me } : {}),
						...(name ? { name } : {}),
						text,
					})),
				now: told(run, this.nameOf).now,
				looks:
					portrait && !looks.some((id) => id.startsWith(`${me}/`))
						? [...looks, portrait]
						: looks,
			})
			if (this.run !== run || this.closed) return
			this.o.picture(picture)
			this.o.world.assets.push(picture)
			if (target?.kind === 'person') {
				const characterId = picture.id.split('/')[0]
				for (const b of state.beats)
					if (!b.me && !b.characterId && beatLabel(b) === target.name)
						b.characterId = characterId
				const actions: CompiledAction[] = []
				// 画着的时候人可能已经走了，刚说过话的才上台。
				if (state.beats.slice(-8).some((b) => b.characterId === characterId))
					this.arrive(characterId, actions)
				this.draw(actions)
			} else if (target) {
				// 画着的时候可能已经走去别处，那里有自己的背景。
				if (!state.stage.background) {
					state.stage.background = { assetId: picture.id, transition: null }
					this.draw([fade('bg', picture.id)])
				}
			} else {
				beat.picture = picture.id
				if (this.current === beat) {
					state.stage.cg = picture.id
					this.draw([fade('bg')])
				} else this.o.note({ kind: 'picture' })
			}
			this.checkpoint()
		} catch (error) {
			if (!this.closed && this.run === run) this.o.failed(error)
		} finally {
			if (!this.closed && this.run === run) {
				this.painting = ''
				this.o.changed()
			}
		}
	}

	/** 看完画，往下走时收起来。 */
	private putAway() {
		const { stage } = this.state
		if (!stage.cg?.startsWith('story-')) return
		stage.cg = null
		this.dirty = true
		this.o.show(stage, [fade('bg')], [])
	}

	// —— 公共 ——

	private listen(actions: CompiledAction[] = []) {
		this.turn = true
		this.quiet = 0
		this.draw(actions)
		void this.save().catch(this.o.failed)
	}

	private draw(actions: CompiledAction[] = [], gestures: Gesture[] = []) {
		this.o.show(this.state.stage, actions, gestures)
		this.o.changed()
	}

	redraw() {
		this.o.show(this.state.stage, [], [])
	}

	private checkpoint() {
		this.dirty = true
		void this.save().catch(this.o.failed)
	}

	/** 同一条线按演出顺序落盘，回看与摘录可等待最近一次写入。 */
	save(): Promise<void> {
		const { run } = this
		const { beats, start, anchor, pending, from } = run.state
		if (!this.dirty || (!beats.length && !pending && !from)) return this.saving
		this.dirty = false
		const snapshot = {
			runId: run.runId,
			role: run.role,
			title:
				this.o.world.chapters
					.find((c) => c.chapterId === start.chapterId)
					?.scenes.find((s) => s.sceneId === start.sceneId)?.title ?? '',
			last: storyRunPreview(beats, !!anchor),
			diverged: !!anchor,
			updatedAt: Date.now(),
			state: structuredClone(run.state),
		} satisfies StoryRun
		const write = async () => {
			await api.save(this.o.work, snapshot)
		}
		this.saving = this.saving.then(write, write).catch((error) => {
			if (this.run === run) this.dirty = true
			throw error
		})
		return this.saving
	}

	/** 从某一句另走一条。原来那条已经存着。 */
	back(index: number) {
		void this.save().catch(this.o.failed)
		this.stop()
		this.run = rewind(this.run, index)
		this.moods.clear()
		this.sketched.clear()
		this.painting = ''
		this.checkpoint()
		this.turn = true
		this.quiet = 0
		this.finished = false
		this.passed = undefined
		this.draw()
	}

	/** 换线前先冻结画面，不能让旧请求在读取另一个存档时继续写。 */
	pause() {
		this.stop()
		this.interrupted = !!this.state.pending
		this.o.changed()
		return this.save()
	}

	private stop() {
		this.generation++
		this.stepping = false
		this.interrupted = false
		this.request?.cancel()
		this.request = undefined
		this.queue = []
		this.busy = false
		this.waiting = false
		this.error = undefined
	}

	close() {
		void this.save().catch(this.o.failed)
		this.stop()
		this.closed = true
		for (const view of this.views.values()) view.waiting?.()
	}
}
