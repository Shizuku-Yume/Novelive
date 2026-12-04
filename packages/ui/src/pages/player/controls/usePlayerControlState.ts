import { CircleAlert } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PlayerSettings } from '../../../../../player/src/contract/playback'
import type { SaveSlot } from '../../../../../player/src/contract/progress'
import { useToast } from '../../../components/Toast'
import { formatErrorText, humanizeError } from '../../../format/errors'
import { scoped } from '../../../i18n'
import type { ControlScreen, PlayerControlsProps } from './control-types'
import { defaultPlayerSettings, schedulePlayback } from './controller'

// Chromium（Electron）支持 focus({ focusVisible: false })，lib.dom 尚未收录，
// 在此补齐类型，避免程序化聚焦把 :focus-visible 焦点环画进系统菜单。
declare global {
	interface FocusOptions {
		focusVisible?: boolean
	}
}

const t = scoped('player')

let rememberedSettings = { ...defaultPlayerSettings }

export function usePlayerControlState({
	workId,
	progress,
	onSave,
	onLoad,
	controller,
	surface,
	chapters,
	awaitingClick,
	onOverlayChange,
}: PlayerControlsProps) {
	const [screen, setScreen] = useState<ControlScreen>(null)
	const [hidden, setHidden] = useState(false)
	const [confirmExit, setConfirmExit] = useState(false)
	const [settings, setSettings] = useState(rememberedSettings)
	const [auto, setAuto] = useState(false)
	const [revision, setRevision] = useState(0)
	const [notice, setNotice] = useState('')
	const toast = useToast()
	const toastError = useCallback(
		(message: string) => toast(message, CircleAlert),
		[toast],
	)
	const [chapterThumbs, setChapterThumbs] = useState<Record<string, string>>({})
	const panel = useRef<HTMLElement>(null)
	useEffect(() => {
		if (!screen) return
		// 打开任何面板都把焦点移进去（IPC-27 的无鼠标契约）：子屏幕优先落
		// 在「返回菜单」——它是离开当前屏幕的导航锚点，键盘流从这里出发
		// 循环；没有标记时退到第一个可用控件。
		const root = panel.current
		const initial = root?.querySelector<HTMLElement>(
			'.nl-focus-initial:not(:disabled, [hidden])',
		)
		const target =
			initial ??
			root?.querySelector<HTMLElement>(
				'button:not(:disabled, [hidden], .nl-page-close, .nl-focus-skip), input:not(:disabled), select:not(:disabled)',
			)
		// 程序化聚焦不能触发 :focus-visible 的焦点卡片，
		// 键盘导航仍由浏览器正常绘制焦点环。
		target?.focus({ focusVisible: false })
	}, [screen])
	useEffect(() => {
		onOverlayChange?.(Boolean(screen) || hidden || confirmExit)
	}, [screen, hidden, confirmExit, onOverlayChange])
	useEffect(
		() => controller?.subscribe(() => setRevision((value) => value + 1)),
		[controller],
	)
	useEffect(() => {
		rememberedSettings = settings
		controller?.applySettings(settings)
	}, [settings, controller])
	useEffect(() => {
		if (!controller) return
		void revision
		return schedulePlayback(
			controller,
			settings,
			auto,
			!!screen || hidden || awaitingClick,
		)
	}, [controller, settings, auto, screen, hidden, revision, awaitingClick])
	useEffect(() => {
		if (surface) surface.dataset.uiHidden = String(hidden)
	}, [hidden, surface])
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (hidden) {
				event.preventDefault()
				event.stopImmediatePropagation()
				setHidden(false)
				return
			}
			if (event.key === 'Escape') {
				event.preventDefault()
				if (confirmExit) setConfirmExit(false)
				else setScreen((value) => (value ? null : 'menu'))
			}
		}
		const context = (event: MouseEvent) => {
			event.preventDefault()
			if (hidden) setHidden(false)
			else setScreen('menu')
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
	}, [hidden, surface, confirmExit])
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
	}
	async function fullscreen() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen()
			else await document.documentElement.requestFullscreen()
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
		setNotice('')
		try {
			const { promise, resolve } = Promise.withResolvers<void>()
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
			await promise
			if (save) await onSave(slot)
			else await onLoad(slot)
			setNotice(save ? t('存档成功') : t('读档完成'))
		} catch (error) {
			// 存档/读档失败必须让创作者看见真实原因，不能无声吞掉（以为存上
			// 其实没有是最重的进度事故）。humanizeError 对登记过的错误给出
			// 本地化人话；未登记的宿主/磁盘错误只剩通用句，原因藏在 detail
			// 里——toast 没有折叠详情面板，detail 必须一起摆出来。
			const humanized = humanizeError(error)
			const reason = formatErrorText(humanized)
			const detail =
				humanized.detail && humanized.detail !== reason
					? ` (${humanized.detail})`
					: ''
			toastError(
				`${save ? t('存档失败。') : t('读档失败。')} ${reason}${detail}`,
			)
		}
	}
	return {
		screen,
		setScreen,
		hidden,
		setHidden,
		confirmExit,
		setConfirmExit,
		settings,
		auto,
		setAuto,
		notice,
		toastError,
		chapterThumbs,
		panel,
		update,
		fullscreen,
		stopPlayback,
		slotAction,
	}
}

export interface PlayerControlState {
	screen: ControlScreen
	setScreen: (
		screen: ControlScreen | ((value: ControlScreen) => ControlScreen),
	) => void
	hidden: boolean
	setHidden: (hidden: boolean) => void
	confirmExit: boolean
	setConfirmExit: (confirm: boolean) => void
	settings: PlayerSettings
	auto: boolean
	setAuto: (auto: boolean) => void
	notice: string
	toastError(message: string): void
	chapterThumbs: Record<string, string>
	panel: React.RefObject<HTMLElement | null>
	update<K extends keyof PlayerSettings>(key: K, value: PlayerSettings[K]): void
	fullscreen(): Promise<void>
	stopPlayback(): void
	slotAction(slot: SaveSlot, save: boolean): Promise<void>
}
