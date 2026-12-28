import type { StoryRunHead, StoryWorld } from '@novelive/creator/contract'
import { BookOpen, Hourglass } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import { Button, EmptyState, StageShell } from '../../kit'
import { api, type StoryWork } from './api'
import { Choose } from './Choose'
import { PlayView } from './PlayView'
import { newRun, type Run } from './run'
import s from './story.module.css'

export function StoryPage() {
	const place = useLocation().state?.story
	return place?.workId ? (
		<StageShell testId="story" className={s.world}>
			<Story key={`${place.workId}:${place.version}`} work={place} />
		</StageShell>
	) : (
		<Navigate to="/" replace />
	)
}

function Story({ work }: { work: StoryWork }) {
	const { t } = useTranslation('story')
	const navigate = useNavigate()
	const { fail } = useJob()
	const [world, setWorld] = useState<StoryWorld>()
	const [runs, setRuns] = useState<StoryRunHead[]>([])
	const [error, setError] = useState<unknown>()
	const [active, setActive] = useState<{
		run: Run
		world: StoryWorld
		key: number
	}>()
	const selection = useRef(0)
	const resume = (runId: string) => {
		if (!world) return
		const key = ++selection.current
		void api.load(work, runId).then((run) => {
			if (key === selection.current) setActive({ run, world, key })
		}, fail)
	}
	const [attempt, retry] = useState(0)
	const refresh = useCallback(
		() => api.runs(work).then(setRuns, fail),
		[work, fail],
	)
	useEffect(() => {
		void attempt
		let live = true
		setError(undefined)
		const request = api.world(work)
		let hooks: ReturnType<typeof api.hooks> | undefined
		request.promise.then(
			(value) => {
				if (!live) return
				setWorld(value)
				const missing = value.chapters.some((c) =>
					c.scenes.some((scene) => !scene.hook),
				)
				if (!missing) return
				// 开局提示只是锦上添花：没写出来照样能选。
				hooks = api.hooks(work)
				hooks.promise.then(
					({ hooks }) => {
						if (!live) return
						const known = new Map(hooks.map((h) => [h.sceneId, h]))
						setWorld((current) =>
							current
								? {
										...current,
										chapters: current.chapters.map((c) => ({
											...c,
											scenes: c.scenes.map((scene) => ({
												...scene,
												...known.get(scene.sceneId),
											})),
										})),
									}
								: current,
						)
					},
					(cause) => console.warn('Story hooks were not written', cause),
				)
			},
			(cause) => {
				if (live) setError(cause)
			},
		)
		void refresh()
		return () => {
			live = false
			request.cancel()
			hooks?.cancel()
		}
	}, [work, attempt, refresh])
	const leave = () => navigate(-1)
	if (error)
		return (
			<div className={s.notice}>
				<EmptyState
					placement="page"
					icon={BookOpen}
					text={humanizeError(error).message}
					actions={
						<>
							<Button variant="ghost" onClick={leave}>
								{t('返回')}
							</Button>
							<Button variant="primary" onClick={() => retry((n) => n + 1)}>
								{t('重试')}
							</Button>
						</>
					}
				/>
			</div>
		)
	if (world && !world.chapters.some((c) => c.scenes.length))
		return (
			<div className={s.notice}>
				<EmptyState
					placement="page"
					icon={Hourglass}
					title={t('本作品还没有可供游玩的章节', { ns: 'player' })}
					text={t('等待第一章发布。', { ns: 'player' })}
					actions={
						<Button variant="ghost" onClick={leave}>
							{t('返回')}
						</Button>
					}
				/>
			</div>
		)
	if (active)
		return (
			<PlayView
				key={active.key}
				work={work}
				world={active.world}
				run={active.run}
				runs={runs}
				onRuns={refresh}
				onSwitch={resume}
				onExit={() => {
					selection.current++
					setActive(undefined)
					setRuns([])
					void refresh()
				}}
			/>
		)
	return (
		<Choose
			world={world}
			last={runs[0]}
			onLeave={leave}
			onResume={resume}
			onStart={(role, start) => {
				if (world)
					setActive({
						run: newRun(role, start),
						world,
						key: ++selection.current,
					})
			}}
		/>
	)
}
