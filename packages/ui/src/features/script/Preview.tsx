import { Pause, Play, Square } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import { Button, ErrorNotice } from '../../kit'
import { assetUrl, compile, type Editor, type Scene } from './document'
import s from './Script.module.css'

type Stage = Awaited<
	ReturnType<typeof import('@novelive/player')['mountPlayerStage']>
>
export function Preview({
	editor,
	scenes,
	scene,
	lineId,
	stop,
}: {
	editor: Editor
	scenes: Scene[]
	scene: Scene
	lineId?: string
	stop: () => void
}) {
	const { t } = useTranslation('script')
	const host = useRef<HTMLDivElement>(null)
	const [error, setError] = useState<string>()
	const [still, freeze] = useState<string>()
	const [capturing, capture] = useState(false)
	const paused = !!still
	useEffect(
		() => () => {
			if (still) URL.revokeObjectURL(still)
		},
		[still],
	)
	const [line, setLine] = useState(lineId)
	const [ended, end] = useState(false)
	const playback = useRef<Awaited<ReturnType<Stage['play']>>>(null)
	const [resume, reset] = useState({
		sceneId: scene.sceneId,
		sentenceId: lineId,
	})
	const position = useRef({ sceneId: scene.sceneId, sentenceId: lineId })
	const current =
		scenes.find((s) => s.sceneId === position.current.sceneId) ?? scene
	useEffect(() => {
		let stage: Stage | undefined
		let live = true
		function fail(reason: unknown) {
			if (live) setError(humanizeError(reason).message)
		}
		async function play() {
			const { mountPlayerStage } = await import('@novelive/player')
			if (!host.current || !live) return
			const all = compile(editor, scenes)
			const chapterId = editor.chapter.chapterId
			const { sceneId, sentenceId } = resume
			const target = all.find((c) => c.scene.id === sceneId)
			const startId =
				target?.beats.find(
					(b) =>
						b.line?.type === 'text' &&
						(!sentenceId || b.line.id === sentenceId),
				)?.line?.id ??
				target?.beats.find((b) => b.line?.type === 'text')?.line?.id
			stage = await mountPlayerStage(host.current, {
				resolveAsset(id) {
					const entry = editor.registry.entries.find((a) => a.id === id)
					if (!entry) throw new Error('Missing asset')
					return assetUrl(entry.path)
				},
				stature: (id) =>
					editor.registry.entries.find((a) => a.id === id)?.stature,
			})
			if (!live) {
				await stage.destroy()
				return
			}
			playback.current = await stage.play({
				scenes: all,
				chapterId,
				speakerNames: editor.speakerNames,
				customMarks: editor.settings.customMarks,
				onError: fail,
				onAssetFailure: fail,
				start: startId
					? { chapterId, sceneId, sentenceId: startId }
					: undefined,
				onBeat: (beat) => {
					if (!live) return
					if (!beat) end(true)
					else if (beat.line?.type === 'text') {
						const owner = all.find((c) => c.beats.includes(beat))
						position.current = {
							sceneId: owner?.scene.id ?? sceneId,
							sentenceId: beat.line.id,
						}
						setLine(beat.line.id)
					}
				},
			})
		}
		if (!paused) void play().catch(fail)
		return () => {
			live = false
			playback.current = null
			if (stage) void stage.destroy()
		}
	}, [editor, scenes, resume, paused])
	async function pause() {
		const active = playback.current
		if (!active) return
		capture(true)
		try {
			const bytes = await active.thumbnail()
			if (playback.current === active)
				freeze(
					URL.createObjectURL(
						new Blob([new Uint8Array(bytes)], { type: 'image/webp' }),
					),
				)
		} catch (reason) {
			setError(humanizeError(reason).message)
		} finally {
			capture(false)
		}
	}
	return (
		<div className={s.preview} data-testid="draft-stage">
			<div className={s.playerViewport} ref={host} data-paused={paused}>
				{still && <img alt={t('草稿预览')} src={still} />}
			</div>
			{error && <ErrorNotice error={{ message: error }} />}
			<div className={s.tools}>
				<strong>
					{t('草稿预览')} · {current.title} ·{' '}
					{t('第 {{n}} 句', {
						n: Math.max(1, current.lines.findIndex((l) => l.id === line) + 1),
					})}
				</strong>
				<Button
					size="sm"
					icon={paused || ended ? Play : Pause}
					loading={capturing}
					onClick={() => {
						if (paused || ended) {
							if (ended)
								position.current = {
									sceneId: scene.sceneId,
									sentenceId: lineId,
								}
							reset({ ...position.current })
							end(false)
							freeze(undefined)
						} else void pause()
					}}
				>
					{ended ? t('重播') : paused ? t('继续') : t('暂停')}
				</Button>
				<Button size="sm" icon={Square} onClick={stop}>
					{t('停止预览')}
				</Button>
			</div>
		</div>
	)
}
