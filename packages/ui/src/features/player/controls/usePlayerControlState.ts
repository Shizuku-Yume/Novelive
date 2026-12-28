import type { PlayerSettings, SaveSlot } from '@novelive/player/contract'
import { Check, CircleAlert } from 'lucide-react'
import {
	useCallback,
	useEffect,
	useEffectEvent,
	useMemo,
	useRef,
	useState,
} from 'react'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import { useToast } from '../../../kit'
import {
	defaultPlayerSettings,
	mergePlayerPreferences,
	pauseAudio,
	schedulePlayback,
} from '../../playback'
import type { ControlScreen, PlayerControlsProps } from './control-types'
import { useDialogue } from './Dialogue'
import { waitingForReadingClick } from './reading-title'

// Chromium（Electron）支持 focus({ focusVisible: false })，lib.dom 尚未收录，
// 在此补齐类型，避免程序化聚焦把 :focus-visible 焦点环画进系统菜单。
declare global {
	interface FocusOptions {
		focusVisible?: boolean
	}
}

const t = scoped('player')

export function usePlayerControlState({
	workId,
	workTitle,
	currentChapter,
	progress,
	readOnly,
	onSave,
	onLoad,
	history,
	onHistoryStep,
	ended,
	controller,
	surface,
	project,
	chapters,
	awaitingClick,
	onOverlayChange,
	onCloseProducer,
}: PlayerControlsProps) {
	const producerOpen = Boolean(onCloseProducer)
	const [screen, setScreen] = useState<ControlScreen>(null)
	const [hidden, setHidden] = useState(false)
	const { dialogue, setDialogue } = useDialogue(
		surface,
		controller,
		!!project && !screen && !hidden && !awaitingClick,
	)
	const clearDialogue = useCallback(() => {
		document.getSelection()?.removeAllRanges()
		setDialogue(undefined)
	}, [setDialogue])
	// 配置尚未读完时只记下实际改过的字段，不能用整份默认值覆盖已保存的偏好。
	const [overrides, setSettings] = useState<Partial<PlayerSettings>>({})
	const settings = useMemo(
		() => ({ ...defaultPlayerSettings, ...overrides }),
		[overrides],
	)
	const [settingsReady, setSettingsReady] = useState(false)
	const hasAudio = useMemo(
		() =>
			currentChapter.scenes.some(
				({ audio }) =>
					(audio?.sound && settings.ambienceEnabled) ||
					(audio?.music && settings.musicEnabled),
			),
		[currentChapter.scenes, settings.ambienceEnabled, settings.musicEnabled],
	)
	const themeKey = `novelive.reading-theme.${workId}`
	const [readingTheme, setReadingTheme] = useState<
		'default' | 'ink' | 'brass' | 'prism'
	>(() => {
		const saved = localStorage.getItem(themeKey)
		return saved === 'ink' || saved === 'brass' || saved === 'prism'
			? saved
			: 'default'
	})
	function chooseReadingTheme(theme: typeof readingTheme) {
		if (theme === 'default') localStorage.removeItem(themeKey)
		else localStorage.setItem(themeKey, theme)
		setReadingTheme(theme)
	}
	const [auto, setAuto] = useState(false)
	const canGoBack = Boolean(history.cursor) && !awaitingClick
	const canAdvance = Boolean(controller) && !awaitingClick && !ended
	const canSave = Boolean(
		!readOnly &&
			window.novelive.host.progress &&
			controller?.frame().position?.chapterId === currentChapter.chapterId,
	)
	const hasQuickSave = progress.saves.some(
		(entry) => entry.slot.kind === 'quick',
	)
	function previous() {
		stopPlayback()
		onHistoryStep('back')
	}
	function advance() {
		stopPlayback()
		controller?.advance(false)
	}
	const [revision, setRevision] = useState(0)
	const showTitlePreview =
		screen === 'settings' && Boolean(workTitle) && readingTheme !== 'default'
	useEffect(() => {
		if (!showTitlePreview || !surface) return
		// 字可能先于演出结束；舞台收尾时没有新的一拍通知。
		const observer = new MutationObserver(() =>
			setRevision((value) => value + 1),
		)
		observer.observe(surface, { subtree: true, attributeFilter: ['aria-busy'] })
		return () => observer.disconnect()
	}, [showTitlePreview, surface])
	function canPreviewTitle() {
		return (
			showTitlePreview &&
			canAdvance &&
			waitingForReadingClick(
				controller?.frame(),
				currentChapter.chapterId,
				surface?.querySelector('.nl-player-stage')?.ariaBusy !== 'false',
				auto || settings.skipRead,
			)
		)
	}
	function previewTitle() {
		if (canPreviewTitle()) setScreen('title')
	}
	const toast = useToast()
	const toastError = useCallback(
		(message: string) => toast(message, CircleAlert),
		[toast],
	)
	const writes = useRef(Promise.resolve())
	useEffect(() => {
		let live = true
		void window.novelive.call('config.get', {}).promise.then(
			(config) => {
				if (!live) return
				setSettingsReady(true)
				if ('configError' in config) {
					setSettings((changes) => ({ muted: true, ...changes }))
					toastError(t('无法读取游玩设置'))
					return
				}
				const { playerDefaults } = config
				if (!playerDefaults) return
				const fullscreen = !!document.fullscreenElement
				setSettings((changes) =>
					mergePlayerPreferences(playerDefaults, changes, fullscreen),
				)
			},
			(cause) => {
				if (!live) return
				setSettingsReady(true)
				setSettings((changes) => ({ muted: true, ...changes }))
				toastError(humanizeError(cause).message)
			},
		)
		return () => {
			live = false
		}
	}, [toastError])
	const persist = useCallback(
		(
			key: keyof PlayerSettings,
			value: PlayerSettings[keyof PlayerSettings],
		) => {
			writes.current = writes.current
				.then(async () => {
					await window.novelive.call('config.update', {
						playerDefaults: { [key]: value },
					}).promise
				})
				.catch((cause) => toastError(humanizeError(cause).message))
		},
		[toastError],
	)
	const [chapterThumbs, setChapterThumbs] = useState<Record<string, string>>({})
	const panel = useRef<HTMLElement>(null)
	const previousScreen = useRef<ControlScreen>(null)
	useEffect(() => {
		const fromTitle = previousScreen.current === 'title'
		previousScreen.current = screen
		if (!screen) return
		const target = panel.current?.querySelector<HTMLElement>(
			screen === 'title'
				? '.play-reading-title'
				: fromTitle
					? '.play-preview-title'
					: '.play-focus-initial',
		)
		// 程序化聚焦不能触发 :focus-visible 的焦点卡片，
		// 键盘导航仍由浏览器正常绘制焦点环。
		target?.focus({ focusVisible: false })
	}, [screen])
	useEffect(() => {
		onOverlayChange?.(Boolean(screen) || hidden)
	}, [screen, hidden, onOverlayChange])
	useEffect(
		() => controller?.subscribe(() => setRevision((value) => value + 1)),
		[controller],
	)
	useEffect(() => {
		if (settingsReady) controller?.applySettings(settings)
	}, [settings, settingsReady, controller])
	useEffect(() => {
		if (!surface) return
		const theme =
			settings.dialogueStyle === 'soft' && readingTheme !== 'default'
				? readingTheme
				: undefined
		if (surface.dataset.readingTheme === theme) return
		if (theme) surface.dataset.readingTheme = theme
		else delete surface.dataset.readingTheme
		// 字体改变后即便总行数不变，分页断点也可能移动。
		surface
			.querySelector('[data-text-finished]')
			?.dispatchEvent(new Event('novelive:player-settings'))
	}, [readingTheme, settings.dialogueStyle, surface])
	const paused =
		!!screen || hidden || awaitingClick || producerOpen || !!dialogue
	useEffect(() => {
		if (surface) pauseAudio(surface, paused)
	}, [surface, paused])
	useEffect(() => {
		if (!controller) return
		void revision
		return schedulePlayback(controller, settings, auto, paused)
	}, [controller, settings, auto, paused, revision])
	useEffect(() => {
		if (surface) surface.dataset.uiHidden = String(hidden)
	}, [hidden, surface])
	const shortcut = useEffectEvent((event: KeyboardEvent) => {
		if (
			screen ||
			producerOpen ||
			dialogue ||
			event.ctrlKey ||
			event.metaKey ||
			event.altKey ||
			(event.target instanceof Element &&
				event.target.closest(
					'input, textarea, select, [contenteditable], [role=alertdialog]',
				))
		)
			return
		switch (event.key) {
			case ' ':
			case 'Enter':
				if (
					event.target instanceof Element &&
					event.target.closest('button, a')
				)
					return
				if (canAdvance) advance()
				break
			case 'ArrowRight':
				if (canAdvance) advance()
				break
			case 'ArrowLeft':
				if (canGoBack) previous()
				break
			case 'h':
				if (!event.repeat) setHidden(true)
				break
			case 'f':
				if (!event.repeat) void fullscreen()
				break
			case 'F5':
				if (canSave && !event.repeat) void slotAction({ kind: 'quick' }, true)
				break
			case 'F9':
				if (hasQuickSave && !event.repeat)
					void slotAction({ kind: 'quick' }, false)
				break
			default:
				return
		}
		event.preventDefault()
	})
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (hidden) {
				event.preventDefault()
				event.stopImmediatePropagation()
				setHidden(false)
				return
			}
			if (event.key === 'Escape') {
				if (dialogue) {
					event.preventDefault()
					clearDialogue()
					return
				}
				if (
					producerOpen ||
					(event.target instanceof HTMLInputElement &&
						event.target.type === 'text') ||
					document.querySelector('[role=alertdialog]')
				)
					return
				event.preventDefault()
				setScreen((value) =>
					value === 'title' ? 'settings' : value ? null : 'menu',
				)
			} else shortcut(event)
		}
		const context = (event: MouseEvent) => {
			event.preventDefault()
			if (hidden) setHidden(false)
			else {
				onCloseProducer?.()
				setScreen('menu')
			}
		}
		const click = (event: MouseEvent) => {
			if (!hidden) return
			event.preventDefault()
			event.stopImmediatePropagation()
			setHidden(false)
		}
		window.addEventListener('keydown', key, true)
		surface?.addEventListener('contextmenu', context)
		window.addEventListener('click', click, true)
		return () => {
			window.removeEventListener('keydown', key, true)
			surface?.removeEventListener('contextmenu', context)
			window.removeEventListener('click', click, true)
		}
	}, [hidden, surface, producerOpen, onCloseProducer, dialogue, clearDialogue])
	useEffect(() => {
		const sync = () =>
			setSettings((value) => ({
				...value,
				fullscreen: !!document.fullscreenElement,
			}))
		document.addEventListener('fullscreenchange', sync)
		return () => document.removeEventListener('fullscreenchange', sync)
	}, [])
	useEffect(() => {
		if (screen !== 'chapters') return
		let cancelled = false
		const slotsByChapter = new Map<string, SaveSlot>()
		for (const entry of progress.saves)
			if (!slotsByChapter.has(entry.snapshot.position.chapterId))
				slotsByChapter.set(entry.snapshot.position.chapterId, entry.slot)
		void Promise.all(
			chapters.map(async (chapter) => {
				const slot = slotsByChapter.get(chapter.chapterId)
				if (!slot) return null
				const image = await window.novelive.host.progress?.thumbnail(
					workId,
					slot,
				)
				return image ? ([chapter.chapterId, image] as const) : null
			}),
		)
			.then((images) => {
				if (!cancelled)
					setChapterThumbs(
						Object.fromEntries(images.filter((entry) => entry !== null)),
					)
			})
			.catch((error: unknown) => {
				if (!cancelled) toastError(formatErrorText(humanizeError(error)))
			})
		return () => {
			cancelled = true
		}
	}, [screen, workId, progress.saves, chapters, toastError])
	function update<K extends keyof PlayerSettings>(
		key: K,
		value: PlayerSettings[K],
	) {
		setSettings((settings) => ({ ...settings, [key]: value }))
		persist(key, value)
	}
	async function fullscreen() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen()
			else await document.documentElement.requestFullscreen()
			persist('fullscreen', !!document.fullscreenElement)
		} catch (error) {
			toastError(
				`${t('无法切换全屏，请重试。')} ${formatErrorText(humanizeError(error))}`,
			)
		}
	}
	function stopPlayback() {
		setAuto(false)
		setSettings((settings) => ({ ...settings, skipRead: false }))
	}
	async function slotAction(slot: Parameters<typeof onSave>[0], save: boolean) {
		setScreen(null)
		if (!save) stopPlayback()
		try {
			const { promise, resolve } = Promise.withResolvers<void>()
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			await promise
			if (save) await onSave(slot)
			else await onLoad(slot)
			toast(save ? t('存档成功') : t('读档完成'), Check)
		} catch (error) {
			// 仅显示本地化提示，不把宿主路径或异常堆栈暴露给读者。
			const humanized = humanizeError(error)
			const reason = formatErrorText(humanized)

			toastError(`${save ? t('存档失败。') : t('读档失败。')} ${reason}`)
		}
	}
	return {
		canAdvance,
		advance,
		canGoBack,
		previous,
		canSave,
		hasQuickSave,
		dialogue,
		clearDialogue,
		screen,
		setScreen,
		hidden,
		setHidden,
		readingTheme,
		chooseReadingTheme,
		showTitlePreview,
		canPreviewTitle: canPreviewTitle(),
		hasAudio,
		previewTitle,
		settings,
		auto,
		setAuto,
		toastError,
		chapterThumbs,
		panel,
		update,
		fullscreen,
		stopPlayback,
		slotAction,
	}
}

export type PlayerControlState = ReturnType<typeof usePlayerControlState>
