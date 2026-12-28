import type { StoryRunHead, StoryWorld } from '@novelive/creator/contract'
import type { StageState } from '@novelive/player/contract'
import { mountStage } from '@novelive/player/stage'
import {
	ArrowUp,
	ChevronDown,
	ChevronsRight,
	LogOut,
	Paintbrush,
	PanelRight,
	PencilLine,
	UserRound,
	UserRoundX,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import {
	Button,
	CompactSelect,
	IconButton,
	StageSurface,
	TextInput,
} from '../../kit'
import { api, type StoryWork } from './api'
import { Panel, Person } from './Panel'
import { Portrait } from './Portrait'
import { type Note, Play } from './play'
import { beatLabel, onStage, type Run, staged } from './run'
import s from './story.module.css'

type Stage = Awaited<ReturnType<typeof mountStage>>
const charsPerSecond = 42
const selfKey = 'novelive.story.self'

const quietSeconds = 8
const resendSeconds = 30

/** 模型正在写；久了说清楚等了多久，还可以不等、重新写。 */
function Writing({ onResend }: { onResend?: () => void }) {
	const { t } = useTranslation('story')
	const [seconds, setSeconds] = useState(0)
	useEffect(() => {
		const timer = setInterval(() => setSeconds((n) => n + 1), 1000)
		return () => clearInterval(timer)
	}, [])
	return (
		<div className={s.writing} role="status" aria-label={t('正在写')}>
			<i />
			<i />
			<i />
			{seconds >= quietSeconds && (
				<span>
					{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
				</span>
			)}
			{onResend && seconds >= resendSeconds && (
				<Button
					size="sm"
					onClick={(event) => {
						event.stopPropagation()
						setSeconds(0)
						onResend()
					}}
				>
					{t('重新写')}
				</Button>
			)}
		</div>
	)
}

/** 打字：逐字显出；点一下先补全。 */
function useTyped(text: string, key: unknown) {
	const [shown, show] = useState({ key, count: 0 })
	const count = shown.key === key ? shown.count : 0
	useEffect(() => {
		const from = performance.now()
		let frame = requestAnimationFrame(function step(now) {
			const next = Math.floor(((now - from) / 1000) * charsPerSecond)
			show((current) =>
				current.key === key && current.count >= text.length
					? current
					: { key, count: next },
			)
			if (next < text.length) frame = requestAnimationFrame(step)
		})
		return () => cancelAnimationFrame(frame)
	}, [text, key])
	return {
		visible: text.slice(0, count),
		rest: text.slice(count),
		done: count >= text.length,
		finish: () => show({ key, count: text.length }),
	}
}

export function PlayView({
	work,
	world,
	run,
	runs,
	onRuns,
	onSwitch,
	onExit,
}: {
	work: StoryWork
	world: StoryWorld
	run: Run
	runs: StoryRunHead[]
	onRuns: () => void
	onSwitch: (runId: string) => void
	onExit: () => void
}) {
	const { t } = useTranslation('story')
	const navigate = useNavigate()
	const { fail } = useJob()
	const host = useRef<HTMLDivElement>(null)
	const input = useRef<HTMLInputElement>(null)
	const [, redraw] = useState(0)
	const [play, setPlay] = useState<Play>()
	const [panel, openPanel] = useState(false)
	const [draft, setDraft] = useState('')
	const [recipient, setRecipient] = useState('')
	const [original, setOriginal] = useState<string>()
	const [notes, setNotes] = useState<(Note & { id: number })[]>([])
	const [hovered, hover] = useState<string>()
	const [visible, setVisible] = useState(
		() => localStorage.getItem(selfKey) !== 'hidden',
	)
	const [pictures, setPictures] = useState<StoryWorld['assets']>([])
	const [seen, setSeen] = useState<StageState>()
	const self = useRef(visible)
	self.current = visible
	const stage = useRef<Stage>(undefined)

	useEffect(() => {
		if (!host.current) return
		const surface = host.current
		const paths = new Map(world.assets.map((a) => [a.id, a]))
		let live = true
		let noteId = 0
		let engine: Play | undefined
		const mounted = mountStage(
			surface,
			{
				resolveAsset: (id) => {
					const asset = paths.get(id)
					if (!asset) throw new Error(id)
					return window.novelive.resourceUrl(asset.path)
				},
				stature: (id) => paths.get(id)?.stature,
			},
			undefined,
			(cause, id) => console.warn('Story asset failed', id, cause),
		)
		void mounted.then((controller) => {
			if (!live) return
			controller.breathing = true
			stage.current = controller
			let last = Promise.resolve()
			const created: Play = new Play({
				work,
				world,
				run,
				changed: () => live && redraw((n) => n + 1),
				show: (state, actions, gestures) => {
					const { characterId } = created.run.role
					const next = staged(
						state,
						{
							characterId,
							portrait: characterId && created.portraitOf(characterId),
							visible: self.current,
						},
						created.diverged,
					)
					setSeen(next)
					const branch = created.run
					last = last
						.then(() => {
							if (!live || branch !== created.run) return
							const done = controller.commit(next, [], actions)
							return done.then(() => {
								if (!live || branch !== created.run) return
								for (const g of gestures)
									controller.gesture(g.characterId, g.motion)
							})
						})
						.catch((cause) => console.warn('Story stage failed', cause))
				},
				note: (note) => {
					const id = ++noteId
					setNotes((all) => [...all, { ...note, id }])
					setTimeout(
						() => live && setNotes((all) => all.filter((n) => n.id !== id)),
						3600,
					)
				},
				picture: (asset) => {
					paths.set(asset.id, asset)
					if (live) setPictures((all) => [...all, asset])
				},
				failed: fail,
			})
			engine = created
			setPlay(created)
			void created.start()
		}, fail)
		return () => {
			live = false
			engine?.close()
			void mounted.then((controller) => controller.destroy())
		}
	}, [work, world, run, fail])

	const beat = play?.current
	const branchId = play?.run.runId
	const faceless = play?.faceless
	const beats = play?.run.state.beats.length ?? 0
	const line = play?.waiting ? '' : (beat?.text ?? '')
	const typed = useTyped(line, `${play?.run.runId}:${beats}:${play?.waiting}`)
	const turn = !!play?.turn && typed.done
	const routeFinished = play?.run.state.routeFinished
	const canFinish = turn && play?.canFinishRoute

	useEffect(() => {
		setOriginal(undefined)
		if (!turn || !play || !branchId || play.diverged || play.finished) return
		let live = true
		void play.original().then((text) => live && setOriginal(text ?? ''), fail)
		return () => {
			live = false
		}
	}, [turn, play, branchId, fail])
	useEffect(() => {
		if (turn && !panel) input.current?.focus({ preventScroll: true })
	}, [turn, panel])

	const forward = useCallback(() => {
		if (!play || panel) return openPanel(false)
		if (!typed.done) return typed.finish()
		if (play.turn) return input.current?.focus()
		void play.advance()
	}, [play, panel, typed])
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				if (!panel) input.current?.blur()
				return
			}
			const typing =
				event.target instanceof HTMLElement &&
				event.target.closest('input, textarea, button, select')
			if (panel || typing || ![' ', 'Enter'].includes(event.key)) return
			event.preventDefault()
			forward()
		}
		window.addEventListener('keydown', key)
		return () => window.removeEventListener('keydown', key)
	}, [forward, panel])

	const me = run.role
	const present = play?.present ?? []
	const absent = !!recipient && !present.includes(recipient)
	const say = (text: string) => {
		if (text && absent) return
		setDraft('')
		setRecipient('')
		input.current?.blur()
		play?.say(text, text && recipient ? recipient : undefined)
	}
	const refresh = () => void play?.save().then(onRuns, fail)
	const portraitOf = (id?: string) => {
		const asset = id && play?.portraitOf(id)
		return world.assets.find((a) => a.id === asset)
	}
	const memo = play?.run.state.memo
	const pendingRecipient = play?.run.state.pending?.recipient
	const place = play?.run.state.cursor
	const chapter = world.chapters.find(
		(c) => c.chapterId === play?.run.state.chapterId,
	)
	const scene = chapter?.scenes.find((x) => x.sceneId === place?.sceneId)
	const next = play?.run.state.ending ? play.nextChapter : undefined
	const error = play?.error ? humanizeError(play.error) : undefined
	const unconfigured =
		(play?.error as { code?: string } | undefined)?.code === 'invalid_config'
	const cast = seen && !seen.cg ? onStage(seen) : []
	const toggle = () => {
		self.current = !visible
		setVisible(!visible)
		localStorage.setItem(selfKey, visible ? 'hidden' : 'shown')
		play?.redraw()
	}
	const noteText = (note: Note) => {
		switch (note.kind) {
			case 'gain':
				return t('得到 {{name}}', { name: note.name })
			case 'lose':
				return t('失去 {{name}}', { name: note.name })
			case 'picture':
				return t('刚才那一幕画好了，在「回看」里')
			case 'warmer':
				return t('{{name}}对你多了几分好感', {
					name: play?.nameOf(note.characterId),
				})
			case 'colder':
				return t('{{name}}对你冷淡了些', {
					name: play?.nameOf(note.characterId),
				})
		}
	}
	return (
		<div
			className={s.play}
			role="presentation"
			onWheel={(event) => {
				if (!panel && event.deltaY < 0 && beats) {
					refresh()
					openPanel(true)
				}
			}}
		>
			<StageSurface>
				<div ref={host} className="nl-player-stage" />
			</StageSurface>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: 整个舞台点一下就是下一句，空格与回车由窗口统一处理 */}
			<div className={s.cast} role="presentation" onClick={forward}>
				{cast.map((c) => (
					// biome-ignore lint/a11y/noStaticElementInteractions: 悬停看关系；键盘在侧栏「人物」里看
					<span
						key={c.characterId}
						role="presentation"
						style={{ '--x': c.transform.x - 480 } as React.CSSProperties}
						onMouseEnter={() =>
							c.characterId !== me.characterId && hover(c.characterId)
						}
						onMouseLeave={() => hover(undefined)}
					/>
				))}
			</div>
			{hovered &&
				memo &&
				play &&
				cast.some((c) => c.characterId === hovered) && (
					<div
						className={s.closeup}
						style={
							{
								'--x':
									(cast.find((c) => c.characterId === hovered)?.transform.x ??
										480) - 480,
							} as React.CSSProperties
						}
					>
						<Person
							name={play.nameOf(hovered)}
							known={play.relationOf(hovered)}
						/>
					</div>
				)}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: 点过的按钮不留住焦点，接着按空格还是下一句 */}
			<header className={s.top} onMouseDown={(event) => event.preventDefault()}>
				<div>
					<strong>
						{(play?.diverged && memo?.where) || scene?.title || chapter?.title}
					</strong>
					<span>{play?.diverged ? memo?.goal : chapter?.title}</span>
				</div>
				{me.characterId && portraitOf(me.characterId) && (
					<IconButton
						className={s.tool}
						icon={visible ? UserRound : UserRoundX}
						label={visible ? t('我不上台') : t('让我也站在台上')}
						onClick={toggle}
					/>
				)}
				<IconButton
					className={s.tool}
					icon={Paintbrush}
					label={play?.placeless ? t('画出这个地方') : t('画下这一幕')}
					disabled={!beat || play?.waiting || !!play?.painting}
					onClick={() =>
						void play?.paint(play.placeless ? { kind: 'place' } : undefined)
					}
				/>
				<IconButton
					className={s.tool}
					icon={PanelRight}
					label={t('回看与现状')}
					aria-expanded={panel}
					onClick={() => {
						if (!panel) refresh()
						openPanel(!panel)
					}}
				/>
				<IconButton
					className={s.tool}
					icon={LogOut}
					label={t('换个开局')}
					onClick={() =>
						play ? void play.pause().then(onExit, fail) : onExit()
					}
				/>
			</header>
			<div className={s.notes} aria-live="polite">
				{play?.painting && (
					<p>
						<span className="ink-shimmer">{play.painting}</span>
					</p>
				)}
				{notes.map((note) => (
					<p key={note.id}>{noteText(note)}</p>
				))}
			</div>
			<div className={s.talk} data-turn={turn || undefined}>
				{error ? (
					<div className={s.options} role="alert">
						<p>
							{unconfigured
								? t('接着演需要先接入一个文字模型。照原作播放不需要。')
								: error.message}
						</p>
						<div>
							<Button
								size="sm"
								variant={unconfigured ? 'secondary' : 'primary'}
								onClick={() => play?.retry()}
							>
								{play?.interrupted ? t('接着写') : t('重试')}
							</Button>
							<Button
								size="sm"
								variant={unconfigured ? 'primary' : 'secondary'}
								onClick={() => navigate('/settings/models')}
							>
								{unconfigured ? t('接入模型') : t('检查模型设置')}
							</Button>
						</div>
					</div>
				) : play?.interrupted ? (
					<div className={s.options}>
						<Button
							variant="unstyled"
							className={s.option}
							onClick={() => play.retry()}
						>
							<small>
								{t('接着写')}
								{pendingRecipient &&
									` · ${t('私下告诉{{name}}', { name: play.nameOf(pendingRecipient) })}`}
							</small>
							<span>
								{play.run.state.pending?.input || t('先看看，让事情继续')}
							</span>
						</Button>
					</div>
				) : (
					turn &&
					play && (
						<div className={s.options} data-testid="story-options">
							{!play.diverged && !play.finished && original !== undefined && (
								<Button
									variant="unstyled"
									className={s.option}
									onClick={() => play.keepOriginal()}
								>
									<small>{t('照原作')}</small>
									<span>{original || t('先听他们说')}</span>
								</Button>
							)}
							{next && (
								<Button
									variant="unstyled"
									className={s.option}
									onClick={() => play.enterNextChapter()}
								>
									<small>{t('进入下一章')}</small>
									<span>{next.title}</span>
								</Button>
							)}
							{canFinish && (
								<Button
									variant="unstyled"
									className={s.option}
									onClick={() => play.finishRoute()}
								>
									<span>{t('在这里结束这条线')}</span>
								</Button>
							)}
							{(play.diverged || play.finished) &&
								!next &&
								(canFinish || !play.run.state.choices.length) && (
									<Button
										variant="unstyled"
										className={s.option}
										onClick={() => say('')}
									>
										<span>{t('先看看，让事情继续')}</span>
									</Button>
								)}
							{play.run.state.choices.map((choice) => (
								<div key={choice} className={s.choice}>
									<Button
										variant="unstyled"
										className={s.option}
										disabled={absent}
										onClick={() => say(choice)}
									>
										<span>{choice}</span>
									</Button>
									<IconButton
										className={`${s.tool} ${s.edit}`}
										icon={PencilLine}
										size="sm"
										label={t('改一改再说')}
										onClick={() => {
											setDraft(choice)
											input.current?.focus()
										}}
									/>
								</div>
							))}
						</div>
					)
				)}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: 点台词也是下一句，空格与回车由窗口统一处理 */}
				<div
					className={s.line}
					role="presentation"
					data-kind={
						beat?.inner ? 'inner' : beat?.name ? 'dialogue' : 'narration'
					}
					data-testid="story-line"
					onClick={forward}
				>
					<strong>
						{!play?.waiting &&
							(beat?.characterId && play
								? play.nameOf(beat.characterId)
								: beat && beatLabel(beat))}
						{faceless && !play?.waiting && !play?.painting && (
							<IconButton
								className={`${s.tool} ${s.portray}`}
								icon={Paintbrush}
								size="sm"
								label={t('画出{{name}}', { name: faceless.name })}
								onClick={(event) => {
									event.stopPropagation()
									void play?.paint(faceless)
								}}
							/>
						)}
					</strong>
					{!play || play.waiting ? (
						<Writing
							onResend={play?.diverged ? () => play.retry() : undefined}
						/>
					) : (
						<p>
							{typed.visible}
							<span className={s.unseen}>{typed.rest}</span>

							{typed.done &&
								!routeFinished &&
								!play.turn &&
								!play.interrupted &&
								!error && (
									<ChevronDown
										className={s.more}
										size={16}
										strokeWidth={1.8}
										aria-hidden="true"
									/>
								)}
						</p>
					)}
				</div>
				{routeFinished ? (
					<div className={s.say}>
						<strong role="status">{t('这条线已结束')}</strong>
						<Button
							size="sm"
							onClick={() => {
								refresh()
								openPanel(true)
							}}
						>
							{t('回看，另走一条线')}
						</Button>
					</div>
				) : (
					<form
						className={s.say}
						onSubmit={(event) => {
							event.preventDefault()
							const text = draft.trim()
							if (text) say(text)
						}}
					>
						{me.characterId && <Portrait asset={portraitOf(me.characterId)} />}
						<CompactSelect
							aria-label={t('说给谁听')}
							value={recipient}
							onChange={setRecipient}
							disabled={!present.length && !recipient}
							options={[
								{ value: '', label: t('公开说') },
								...present.map((id) => ({
									value: id,
									label: t('私下告诉{{name}}', { name: play?.nameOf(id) }),
								})),
								...(absent
									? [
											{
												value: recipient,
												label: t('对方已离开'),
												disabled: true,
											},
										]
									: []),
							]}
						/>
						<TextInput
							ref={input}
							className={s.words}
							value={draft}
							maxLength={2000}
							autoComplete="off"
							aria-label={t('说话或行动')}
							placeholder={
								play?.finished
									? t('原作到这里结束了，你可以接着往下')
									: turn
										? t('轮到你了。直接说话，动作写在（）里')
										: t('随时可以插话或行动')
							}
							onChange={setDraft}
							onKeyDown={(event) => {
								// 还没轮到我、也没写东西时，空格和回车照样是下一句。
								if (turn || draft || ![' ', 'Enter'].includes(event.key)) return
								event.preventDefault()
								forward()
							}}
						/>
						<IconButton
							className={s.tool}
							icon={ChevronsRight}
							label={t('先看看，让事情继续')}
							onClick={() => {
								if (!play) return
								// 最后一句还在出字时，点一下只是把它显示完，不算跳过我的回合。
								if (!turn) forward()
								else if (play.diverged || play.finished) say('')
								else play.keepOriginal()
							}}
						/>
						<IconButton
							type="submit"
							className={s.send}
							variant="primary"
							icon={ArrowUp}
							label={t('发送')}
							disabled={!draft.trim() || !play || absent}
						/>
					</form>
				)}
			</div>
			{play && (
				<Panel
					key={routeFinished ? 'finished' : 'playing'}
					open={panel}
					onClose={() => openPanel(false)}
					play={play}
					work={work}
					runs={runs}
					portraitOf={portraitOf}
					pictureOf={(id) =>
						[...pictures, ...world.assets].find((a) => a.id === id)
					}
					onBack={(index) => {
						openPanel(false)
						setRecipient('')
						setDraft('')
						setNotes([])
						hover(undefined)
						play.back(index)
						refresh()
					}}
					onRemove={(runId) => api.remove(work, runId).then(onRuns, fail)}
					onNextChapter={() => {
						openPanel(false)
						play.enterNextChapter()
					}}
					onSwitch={(runId) => {
						openPanel(false)
						if (runId !== play.run.runId) {
							void play.pause().then(() => onSwitch(runId), fail)
						}
					}}
				/>
			)}
		</div>
	)
}
