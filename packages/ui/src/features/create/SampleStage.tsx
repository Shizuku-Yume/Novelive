import type { CommandOutput } from '@novelive/creator/contract'
import { type Beat, compileScript } from '@novelive/format/script'
import type { PlayerStage } from '@novelive/player/stage'
import { ChevronRight, Pause, Play, RotateCcw } from 'lucide-react'
import {
	type CSSProperties,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { formatErrorText, humanizeError } from '../../format/errors'
import { Button, NextGlyph, StageSurface } from '../../kit'
import {
	defaultPlayerSettings,
	minimalControlsController,
	type PlayerControlsController,
	schedulePlayback,
} from '../playback'
import s from './Sample.module.css'

export function SampleStage({
	workId,
	result,
	firstPreview,
	children,
}: {
	workId: string
	result: CommandOutput<'sample.run'>
	firstPreview: boolean
	children: ReactNode
}) {
	const { t } = useTranslation('create')
	const host = useRef<HTMLDivElement>(null)
	const [stage, setStage] = useState<PlayerStage>()
	const [controls, setControls] = useState<PlayerControlsController>()
	const [auto, setAuto] = useState(false)
	const [ended, setEnded] = useState(false)
	const [ready, setReady] = useState(false)
	const [issue, fail] = useState('')
	const [settingsIssue, setSettingsIssue] = useState('')
	const [round, replay] = useState(0)
	const [settings, setSettings] = useState(defaultPlayerSettings)
	const [settingsReady, setSettingsReady] = useState(false)
	useEffect(() => {
		let live = true
		void window.novelive.call('config.get', {}).promise.then(
			(config) => {
				if (!live) return
				setSettingsReady(true)
				if ('configError' in config || !config.playerDefaults) return
				const { dialogueStyle, ...defaults } = config.playerDefaults
				setSettings({
					...defaultPlayerSettings,
					...defaults,
					dialogueStyle: dialogueStyle === 'paper' ? 'paper' : 'soft',
					skipRead: false,
				})
			},
			(error) => {
				if (!live) return
				setSettingsReady(true)
				setSettingsIssue(formatErrorText(humanizeError(error)))
			},
		)
		return () => {
			live = false
		}
	}, [])
	useEffect(() => {
		if (settingsReady) controls?.applySettings(settings)
		host.current?.style.setProperty(
			'--player-font-size',
			`max(var(--text-16), ${settings.fontSize / 14.4}cqw)`,
		)
	}, [controls, settings, settingsReady])
	const { playback, artworkPath, art } = result
	const illustrated = art?.targets.some((target) => target.status === 'ready')
	const { registry, chapter, accent } = playback
	useEffect(() => {
		const surface = host.current
		if (!surface) return
		let live = true
		const mounting = import('@novelive/player').then(({ mountPlayerStage }) =>
			mountPlayerStage(surface, {
				async resolveAsset(assetId) {
					const target = art?.targets.find((item) => item.assetId === assetId)
					if (target?.cachePath)
						return window.novelive.resourceUrl(target.cachePath)
					const asset = await window.novelive.call('production.resolveAsset', {
						workId,
						assetId,
					}).promise
					if (!asset) throw new Error(t('找不到素材'))
					return window.novelive.resourceUrl(asset.cachePath)
				},
				stature: (id) =>
					registry.entries.find((entry) => entry.id === id)?.stature,
			}),
		)
		void mounting.then(
			(value) => {
				if (live) setStage(value)
			},
			(error) => {
				if (live) fail(formatErrorText(humanizeError(error)))
			},
		)
		return () => {
			live = false
			void mounting.then(
				(value) => value.destroy(),
				() => {},
			)
		}
	}, [registry, workId, t, art])

	// Each replay uses the stage's private progress, never a published chapter's save slots.
	useEffect(() => {
		const surface = host.current
		if (!stage || !surface || !settingsReady) return
		const controller = new AbortController()
		const { signal } = controller
		const { script, speakers, speakerNames, customMarks } = playback
		let id = 0
		const compiled = compileScript(script, {
			makeId: (bytes) => (++id).toString(16).padStart(bytes * 2, '0'),
			paragraphIds: chapter.paragraphIds,
			sceneIds: chapter.sceneIds,
			assets: registry.entries,
			speakers,
			customMarks: Object.keys(customMarks),
			playback: true,
		})
		if (!compiled.ok) {
			fail(t('样片无法播放，请重新选段。'))
			return
		}
		fail('')
		setEnded(false)
		setReady(false)
		let current: Beat | undefined
		let rendered: ((beat: Beat | undefined) => void) | undefined
		const report = (error: unknown) => {
			if (!signal.aborted) fail(formatErrorText(humanizeError(error)))
		}
		void stage
			.play({
				silent: true,
				scenes: compiled.scenes,
				chapterId: chapter.chapterId,
				speakerNames,
				customMarks,
				endText: '',
				instantFirstLine: firstPreview && round === 0,
				onBeat(beat) {
					if (signal.aborted) return
					current = beat
					rendered?.(beat)
					if (!beat) {
						setEnded(true)
						setAuto(false)
					}
				},
				onError: report,
				onAssetFailure() {
					if (!signal.aborted) fail(t('部分画面无法载入，仍可继续阅读。'))
				},
			})
			.then((run) => {
				if (signal.aborted) return run.stop()
				signal.addEventListener('abort', () => run.stop(), { once: true })
				const player = minimalControlsController(
					surface,
					chapter.chapterId,
					compiled.scenes,
					'reread',
					run.progress,
					signal,
				)
				rendered = player.rendered
				rendered(current)
				setControls(player)
			}, report)
		return () => {
			controller.abort()
			setControls(undefined)
		}
	}, [
		stage,
		settingsReady,
		playback,
		registry,
		chapter,
		round,
		firstPreview,
		t,
	])

	useEffect(() => {
		if (!controls) return
		let cancel: (() => void) | undefined
		const update = () => {
			cancel?.()
			const frame = controls.frame()
			setReady(!!(frame.ready && frame.pageReady && !frame.scripted))
			cancel = schedulePlayback(controls, settings, auto, false)
		}
		const off = controls.subscribe(update)
		update()
		return () => {
			off()
			cancel?.()
		}
	}, [controls, auto, settings])

	return (
		<>
			<div
				className={s.screen}
				data-testid="sample-stage"
				style={
					accent ? ({ '--work-accent': accent } as CSSProperties) : undefined
				}
			>
				{!illustrated &&
					(artworkPath ? (
						<img
							className={s.artwork}
							src={window.novelive.resourceUrl(artworkPath)}
							alt=""
						/>
					) : (
						!ended && (
							<div className={s.imprint} aria-hidden="true">
								{chapter.title}
							</div>
						)
					))}
				<StageSurface
					ref={host}
					data-contained=""
					data-character-lighting={settings.characterLighting}
				/>
				{ready && !ended && <NextGlyph host={host} />}
				{ended && (
					<div className={s.end} role="status">
						{t('样片结束')}
					</div>
				)}
			</div>
			{(issue || settingsIssue) && <p role="alert">{issue || settingsIssue}</p>}
			<div className={s.lineup}>
				<div className={s.transport}>
					<Button
						size="sm"
						variant="ghost"
						icon={RotateCcw}
						disabled={!stage || !settingsReady}
						onClick={() => replay((n) => n + 1)}
					>
						{t('重新播放')}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						icon={auto ? Pause : Play}
						disabled={!controls || ended}
						onClick={() => setAuto(!auto)}
					>
						{auto ? t('暂停') : t('自动播放')}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						icon={ChevronRight}
						disabled={!controls || ended}
						onClick={() => controls?.advance(false)}
					>
						{t('下一句')}
					</Button>
				</div>
				{children}
			</div>
		</>
	)
}
