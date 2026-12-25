import { Maximize, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, NextGlyph, StageSurface } from '../../kit'
import { assetUrl, compile, type Editor, plain, type Scene } from './document'
import s from './Script.module.css'

type Stage = Awaited<
	ReturnType<typeof import('@novelive/player')['mountPlayerStage']>
>

/** 空行还没写完，先不上台，免得整章编译不过。 */
function staged(scenes: Scene[]) {
	return scenes
		.map((scene) => ({
			...scene,
			lines: scene.lines.filter(
				(line) => line.kind === 'wait' || plain(line.body).trim(),
			),
		}))
		.filter((scene) => scene.lines.length)
}

/** 草稿舞台：点舞台往下走，下面的台词跟着；点哪句台词，舞台就到哪句。 */
export function Preview({
	editor,
	scenes,
	sceneId,
	lineId,
	onMove,
	playtest,
	close,
}: {
	editor: Editor
	scenes: Scene[]
	sceneId: string
	lineId?: string
	onMove: (sceneId: string, lineId: string) => void
	/** 本章还没发布时没有。 */
	playtest?: () => void
	close: () => void
}) {
	const { t } = useTranslation('script')
	const host = useRef<HTMLDivElement>(null)
	const [stage, setStage] = useState<Stage>()
	const [note, setNote] = useState<string>()
	const [finished, finish] = useState(false)
	const move = useRef(onMove)
	move.current = onMove
	const run = useRef<{
		scenes: Scene[]
		line?: string
		ended?: boolean
		stop(): void
	}>(undefined)
	useEffect(() => {
		const surface = host.current
		if (!surface) return
		let live = true
		const find = (id: string) =>
			editor.registry.entries.find((entry) => entry.id === id)
		const mounted = import('@novelive/player').then(({ mountPlayerStage }) =>
			mountPlayerStage(surface, {
				resolveAsset(id) {
					const entry = find(id)
					if (!entry) throw new Error('Missing asset')
					return assetUrl(entry.path)
				},
				stature: (id) => find(id)?.stature,
			}),
		)
		mounted.then(
			(value) => {
				if (live) setStage(value)
			},
			(cause) => {
				if (live) setNote(humanizeError(cause).message)
			},
		)
		const observer = new MutationObserver(() =>
			finish(
				surface.querySelector<HTMLElement>('.nl-player-text')?.dataset
					.textFinished === 'true',
			),
		)
		observer.observe(surface, {
			subtree: true,
			childList: true,
			attributeFilter: ['data-text-finished'],
		})
		return () => {
			live = false
			observer.disconnect()
			run.current?.stop()
			run.current = undefined
			setStage(undefined)
			void mounted.then(
				(value) => value.destroy(),
				() => {},
			)
		}
	}, [editor])
	useEffect(() => {
		const surface = host.current
		if (!stage || !surface) return
		const previous = run.current
		const edited = Boolean(previous && previous.scenes !== scenes)
		// 舞台自己走到的句子，不用再放一遍。
		if (previous && !edited && previous.line === lineId) return
		const timer = setTimeout(
			() => {
				const chapterId = editor.chapter.chapterId
				let compiled: ReturnType<typeof compile>
				try {
					compiled = compile(editor, staged(scenes))
				} catch (cause) {
					setNote(humanizeError(cause).message)
					return
				}
				setNote(undefined)
				const lines = scenes.find((item) => item.sceneId === sceneId)?.lines
				const from = Math.max(
					0,
					lines?.findIndex((line) => line.id === lineId) ?? 0,
				)
				const texts = new Set(
					compiled
						.find(({ scene }) => scene.id === sceneId)
						?.beats.flatMap(({ line }) =>
							line?.type === 'text' && line.id ? [line.id] : [],
						),
				)
				const start =
					lines?.slice(from).find((line) => texts.has(line.id)) ??
					lines?.findLast((line) => texts.has(line.id))
				previous?.stop()
				const controller = new AbortController()
				const current: NonNullable<typeof run.current> = {
					scenes,
					line: lineId,
					stop: () => controller.abort(),
				}
				run.current = current
				// 改字时整句直接出来，不重新逐字打一遍。
				if (edited) surface.style.setProperty('--player-text-delay', '0ms')
				const fail = (cause: unknown) => {
					if (run.current === current) setNote(humanizeError(cause).message)
				}
				void stage
					.play({
						scenes: compiled,
						chapterId,
						speakerNames: editor.speakerNames,
						customMarks: editor.settings.customMarks,
						endText: t('本章结束，点一下从头再放'),
						onError: fail,
						onAssetFailure: () => {
							if (run.current === current)
								setNote(t('有画面还没画好，先用占位图。'))
						},
						start: start && { chapterId, sceneId, sentenceId: start.id },
						onBeat: (beat) => {
							if (run.current !== current) return
							surface.style.removeProperty('--player-text-delay')
							current.ended = !beat
							if (beat?.line?.type !== 'text' || !beat.line.id) return
							const owner = compiled.find(({ beats }) => beats.includes(beat))
							current.line = beat.line.id
							move.current(owner?.scene.id ?? sceneId, beat.line.id)
						},
					})
					.then((playback) => {
						if (controller.signal.aborted) playback.stop()
						else current.stop = () => playback.stop()
					}, fail)
			},
			edited ? 250 : 0,
		)
		return () => clearTimeout(timer)
	}, [stage, editor, scenes, sceneId, lineId, t])
	const tool = (
		label: string,
		Icon: typeof X,
		action?: () => void,
		tip = label,
	) => (
		<Button
			variant="unstyled"
			className={s.stageTool}
			aria-label={label}
			title={tip}
			disabled={!action}
			onClick={action}
		>
			<Icon size={16} strokeWidth={1.8} aria-hidden="true" />
		</Button>
	)
	return (
		<div className={s.previewArea}>
			<div className={s.previewStage} data-testid="draft-stage">
				<StageSurface
					ref={host}
					data-contained=""
					onClickCapture={(event) => {
						const first = staged(scenes)[0]
						if (!run.current?.ended || !first) return
						event.stopPropagation()
						run.current.ended = false
						move.current(first.sceneId, first.lines[0].id)
					}}
				/>
				{finished && <NextGlyph host={host} />}
				{note && (
					<p className={s.stageNote} role="status">
						{note}
					</p>
				)}
				<div className={s.stageTools}>
					{tool(
						t('全屏试玩'),
						Maximize,
						playtest,
						playtest ? undefined : t('本章发布后可以全屏试玩'),
					)}
					{tool(t('退出预览'), X, close)}
				</div>
			</div>
		</div>
	)
}
