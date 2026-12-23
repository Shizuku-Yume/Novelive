import type { WorkSettings } from '@novelive/format/model'
import type {
	Beat,
	CompiledAction,
	CompiledScene,
} from '@novelive/format/script'
import { playerPlaybackDefaults, toPlaybackBeats } from '../contract/playback'
import type {
	PlayerResources,
	StageSnapshot,
	StageState,
} from '../contract/stage'
import {
	captureSnapshot,
	PlaybackProgress,
	restoreSnapshot,
	type SnapshotRenderer,
} from '../progress'
import { mountText } from '../text'
import { AssetWindow, lookahead } from './assets'
import { PixiStage } from './renderer'
import {
	activePerformances,
	direct,
	emptyStage,
	previewOpening,
	stageAssets,
} from './state'

export { AssetWindow, lookahead } from './assets'
export { PixiStage } from './renderer'
export { direct, emptyStage, slotX, stageAssets } from './state'

function samePosition(
	a: StageSnapshot['position'],
	b: StageSnapshot['position'],
) {
	return (
		a.chapterId === b.chapterId &&
		a.sceneId === b.sceneId &&
		a.sentenceId === b.sentenceId
	)
}

export async function mountStage(
	host: HTMLElement,
	resources: PlayerResources,
	restartText: SnapshotRenderer['restartText'] = () => {},
	onAssetFailure: (error: unknown, id: string) => void,
) {
	const renderer = new PixiStage()
	const assets = new AssetWindow(resources, onAssetFailure)
	await renderer.mount(host)
	let state = emptyStage()
	let disposed = false
	const controller = {
		get state() {
			return structuredClone(state)
		},
		async commit(
			next: typeof state,
			upcoming: readonly string[] = [],
			actions: Parameters<PixiStage['commit']>[2] = [],
			instant = false,
			onReady?: () => void,
		) {
			renderer.complete()
			await assets.sync([...stageAssets(state), ...stageAssets(next)], upcoming)
			if (disposed) return
			const animation = renderer.commit(next, assets, actions, instant)
			state = structuredClone(next)
			onReady?.()
			await animation
			await assets.sync(stageAssets(state), upcoming)
		},
		async restore(
			snapshot: StageSnapshot,
			upcoming: readonly string[] = [],
		): Promise<void> {
			await restoreSnapshot(snapshot, {
				setState: (next) => controller.commit(next, upcoming, [], true),
				replayState: (action) =>
					controller.commit(direct(state, action), upcoming, [action]),
				restartText,
			})
		},
		async setState(next: StageState): Promise<void> {
			await controller.commit(next, [], [], true)
		},
		async replayState(action: CompiledAction): Promise<void> {
			await controller.commit(direct(state, action), [], [action])
		},
		restartText,
		thumbnail: (visibleHeight = 1) => renderer.thumbnail(visibleHeight),
		complete: () => renderer.complete(),
		gesture: (...gesture: Parameters<PixiStage['gesture']>) =>
			renderer.gesture(...gesture),
		set breathing(value: boolean) {
			renderer.breathing = value
		},
		async destroy() {
			disposed = true
			renderer.destroy()
			await assets.destroy()
		},
	}
	return controller
}

export interface PlaybackParams {
	scenes: readonly CompiledScene[]
	onError: (error: unknown) => void
	speakerNames?: Readonly<Record<string, string>>
	onBeat?: (beat: Beat | undefined) => void
	customMarks?: WorkSettings['customMarks']
	chapterId?: string
	restore?: StageSnapshot
	start?: StageSnapshot['position']
	onSnapshot?(snapshot: StageSnapshot): void
	endText?: string
	progress?: PlaybackProgress
	initialActions?: readonly CompiledAction[]
	/**
	 * 素材缺失或解码失败的非致命上报口：播放器已按产品契约把该素材降级为
	 * 占位纹理并继续播放（docs/player.md「需要处理章节」），宿主必须把原因
	 * 呈现在不阻断播放的可见渠道（toast / 预览错误态）。onError 仍用于
	 * 中断播放的致命失败。
	 */
	onAssetFailure: (error: unknown, id: string) => void
}

export interface PlayerPlayback {
	progress: PlaybackProgress
	readonly state: StageState
	readonly snapshot: StageSnapshot | null
	thumbnail(): Promise<Uint8Array>
	restore(saved: StageSnapshot): Promise<void>
	/** 结束本轮播放：监听器、计时器与文本立即拆除，舞台画面随后复位。 */
	stop(): void
}

export interface PlayerStage {
	/**
	 * 在同一个渲染舞台上开始新一轮播放。任何在途的上一轮换立即作废并复位，
	 * 渲染器、画布与未变化素材的纹理保留；资源地址变化的素材重新加载。
	 */
	play(params: PlaybackParams): Promise<PlayerPlayback>
	reloadAssets(assetIds?: readonly string[]): Promise<void>
	thumbnail(visibleHeight?: number): Promise<Uint8Array>
	destroy(): Promise<void>
}

/**
 * 长寿的播放器舞台：DOM、PixiStage 与 AssetWindow 只创建一次，
 * 每次读档／换章／重看经 play 在干净状态上重启播放循环，
 * 不再付出 WebGL 初始化与纹理重解码的成本。
 */
export async function mountPlayerStage(
	host: HTMLElement,
	resources: PlayerResources,
): Promise<PlayerStage> {
	const element = document.createElement('div')
	element.className = 'nl-player-stage'
	host.append(element)
	const viewport = document.createElement('div')
	Object.assign(viewport.style, {
		position: 'absolute',
		inset: '0',
		overflow: 'hidden',
	})
	element.append(viewport)
	const overlay = document.createElement('div')
	overlay.className = 'nl-player-overlay'
	overlay.style.fontFamily = 'var(--font-body)'
	const renderer = new PixiStage()
	// 素材上报转发给当前一轮播放的上报口；已作废轮次的加载收尾不再上报。
	let assetFailure: (error: unknown, id: string) => void = () => {}
	const assets = new AssetWindow(resources, (error, id) =>
		assetFailure(error, id),
	)
	await renderer.mount(viewport)
	element.append(overlay)

	let state = emptyStage()
	let generation = 0
	let current:
		| { playback: PlayerPlayback; stop(): void; upcoming(): readonly string[] }
		| undefined
	let destroyed = false

	function commit(
		gen: number,
		next: typeof state,
		upcoming: readonly string[] = [],
		actions: Parameters<PixiStage['commit']>[2] = [],
		instant = false,
		onReady?: () => void,
	) {
		return (async () => {
			if (destroyed || gen !== generation) return
			renderer.complete()
			await assets.sync([...stageAssets(state), ...stageAssets(next)], upcoming)
			if (destroyed || gen !== generation) return
			const animation = renderer.commit(next, assets, actions, instant)
			state = structuredClone(next)
			onReady?.()
			await animation
			// reset() completes the previous animation during play(). Its cleanup
			// must not evict assets already requested by the new playback.
			if (destroyed || gen !== generation) return
			await assets.sync(stageAssets(state), upcoming)
		})()
	}

	async function play(params: PlaybackParams): Promise<PlayerPlayback> {
		if (destroyed) throw new Error('舞台已销毁')
		const gen = ++generation
		current?.stop()
		overlay.replaceChildren()
		renderer.reset()
		state = emptyStage()
		assets.invalidate()
		// 画布在播放停止时从 DOM 摘下（与销毁舞台一致的暗场视觉），
		// 新一轮播放开始即挂回；WebGL 上下文与纹理全程存活。
		if (!renderer.app.canvas.isConnected)
			viewport.replaceChildren(renderer.app.canvas)
		const controller = new AbortController()
		const signal = controller.signal
		assetFailure = (error, id) => {
			if (!signal.aborted) params.onAssetFailure(error, id)
		}
		const chapterId =
			params.chapterId ??
			params.restore?.position.chapterId ??
			params.start?.chapterId ??
			'local'
		const beats = toPlaybackBeats(
			chapterId,
			params.scenes,
			params.speakerNames ?? {},
		)
		const sourceBeats = params.scenes.flatMap((scene) => scene.beats)
		const start = params.restore?.position ?? params.start
		const startIndex = start
			? beats.findIndex(
					(beat) =>
						beat.cue.kind === 'text' &&
						beat.cue.position.sceneId === start.sceneId &&
						beat.cue.position.sentenceId === start.sentenceId,
				)
			: 0
		if (startIndex < 0) {
			assetFailure = () => {}
			throw new Error('存档中的句子已不存在')
		}
		const initialActions =
			params.initialActions ??
			(startIndex > 0
				? sourceBeats.slice(0, startIndex).flatMap((beat) => beat.actions)
				: undefined)
		let restoring = params.restore
		const positions = beats.flatMap((beat) =>
			beat.cue.kind === 'text' ? [beat.cue.position] : [],
		)
		const order = (position: StageSnapshot['position']) =>
			positions.findIndex((entry) => samePosition(entry, position))
		const progress =
			params.progress ?? new PlaybackProgress((a, b) => order(a) - order(b))
		progress.openChapter(chapterId)
		let snapshot: StageSnapshot | null = null
		let index = startIndex - 1
		let busy = false
		let rearmOnIdle = false
		function setBusy(value: boolean) {
			if (signal.aborted) return
			busy = value
			element.ariaBusy = String(value)
			if (!value && rearmOnIdle) {
				rearmOnIdle = false
				const text = overlay.querySelector<HTMLElement>('.nl-player-text')
				const finished = text?.dataset.textFinished
				if (text && finished !== undefined)
					text.setAttribute('data-text-finished', finished)
			}
		}
		let timer: ReturnType<typeof setTimeout> | undefined
		let scheduleId = 0
		let textRenderer: ReturnType<typeof mountText> | undefined
		let displayedText: StageState['text'] = null
		let displayedAuto = false
		let displayedSkip = false
		let textSpeed: number = playerPlaybackDefaults.textMillisecondsPerCharacter
		function setting(name: string, fallback: number) {
			const value = Number.parseFloat(host.style.getPropertyValue(name))
			return Number.isFinite(value) ? value : fallback
		}
		async function schedule(beat: (typeof beats)[number]) {
			const id = ++scheduleId
			clearTimeout(timer)
			if (beat.advance.kind !== 'click' && !signal.aborted) {
				let currentText: typeof textRenderer
				do {
					currentText = textRenderer
					await currentText?.finished
				} while (
					currentText !== textRenderer &&
					!signal.aborted &&
					id === scheduleId
				)
				if (signal.aborted || id !== scheduleId) return
				timer = setTimeout(
					() => void advance(),
					beat.advance.kind === 'delay' ? beat.advance.seconds * 1000 : 0,
				)
			}
		}
		function renderText(
			text: StageState['text'],
			auto = beats[index]?.advance.kind !== 'click',
			skip = false,
		) {
			if (signal.aborted) return
			textRenderer?.dispose()
			textRenderer = undefined
			displayedText = text
			displayedAuto = auto
			displayedSkip = skip
			textSpeed = setting(
				'--player-text-delay',
				playerPlaybackDefaults.textMillisecondsPerCharacter,
			)
			overlay.replaceChildren()
			if (text) {
				const box = document.createElement('div')
				box.className =
					text.kind === 'caption' ? 'nl-player-caption' : 'nl-player-textbox'
				box.dataset.kind = text.kind
				if (text.kind === 'dialogue' || text.kind === 'inner') {
					const name = document.createElement('div')
					name.className = 'nl-player-name'
					name.textContent = text.displayName ?? ''
					box.append(name)
				}
				const content = document.createElement('div')
				content.className = 'nl-player-text'
				content.dataset.textFinished = 'false'
				box.append(content)
				overlay.append(box)
				textRenderer = mountText(content, text.content, {
					customMarks: params.customMarks,
					viewport: {
						element: overlay,
						textHeight() {
							const above =
								content.getBoundingClientRect().top -
								box.getBoundingClientRect().top
							const style = getComputedStyle(box)
							return (
								overlay.clientHeight -
								above -
								Number.parseFloat(style.paddingBottom) -
								Number.parseFloat(style.borderBottomWidth)
							)
						},
					},
					millisecondsPerCharacter: textSpeed,
					auto,
					continueImmediately: auto && text.kind !== 'caption',
					minimumLines: text.kind === 'caption' ? 1 : 3,
					skip,
					get autoSpeedMultiplier() {
						return (
							1 /
							setting(
								'--player-auto-multiplier',
								playerPlaybackDefaults.autoPlaySpeedMultiplier,
							)
						)
					},
				})
				const currentText = textRenderer
				void currentText.finished.then(() => {
					if (textRenderer === currentText && !signal.aborted)
						content.dataset.textFinished = 'true'
				})
			}
		}
		const restartText: SnapshotRenderer['restartText'] = (text) =>
			renderText(text)
		async function restoreStage(
			saved: StageSnapshot,
			upcoming: readonly string[],
		): Promise<void> {
			await restoreSnapshot(saved, {
				setState: (next) => commit(gen, next, upcoming, [], true),
				replayState: (action) =>
					commit(gen, direct(state, action), upcoming, [action]),
				restartText,
			})
		}
		async function advance() {
			if (busy || signal.aborted) return
			setBusy(true)
			try {
				const beat = beats[++index]
				if (!beat) {
					renderText(null)
					if (!signal.aborted) {
						overlay.textContent = params.endText ?? '本章结束'
					}
					params.onBeat?.(undefined)
					return
				}
				const report = () => {
					if (signal.aborted) return
					params.onBeat?.(sourceBeats[index])
					if (beat.cue.kind === 'text') {
						snapshot = captureSnapshot(
							beat.cue.position,
							{ ...structuredClone(state), text: state.text ?? beat.cue.text },
							[
								...activePerformances(beat.actions, state),
								{ restore: 'restart-text' },
							],
						)
						progress.record(snapshot)
						params.onSnapshot?.(structuredClone(snapshot))
					}
				}
				if (restoring) {
					const saved = restoring
					restoring = undefined
					await restoreStage(saved, lookahead(beats, index + 1))
					report()
				} else {
					let next = structuredClone(state)
					if (index === startIndex && initialActions?.length) {
						for (const action of initialActions) next = direct(next, action)
						next = previewOpening(next, beat.actions)
						await commit(gen, next, lookahead(beats, index + 1), [], true)
					}
					for (const action of beat.actions) next = direct(next, action)
					next.text = beat.cue.kind === 'text' ? beat.cue.text : null
					await commit(
						gen,
						next,
						lookahead(beats, index + 1),
						beat.actions,
						false,
						() => {
							renderText(next.text)
							report()
						},
					)
				}
				if (signal.aborted) return
				void schedule(beat)
			} catch (error) {
				if (!signal.aborted) params.onError(error)
			} finally {
				setBusy(false)
			}
		}
		const click = () => {
			if (busy) {
				rearmOnIdle = true
				renderer.complete()
			} else if (
				!textRenderer?.click() &&
				beats[index]?.advance.kind === 'click'
			)
				void advance()
		}
		const settingsChanged = () => {
			if (
				displayedText &&
				textSpeed !==
					setting(
						'--player-text-delay',
						playerPlaybackDefaults.textMillisecondsPerCharacter,
					)
			)
				renderText(displayedText, displayedAuto, displayedSkip)
		}
		const skip = () => {
			if (displayedText && displayedAuto && !displayedSkip)
				renderText(displayedText, true, true)
		}
		host.addEventListener('click', click)
		host.addEventListener('novelive:player-settings', settingsChanged)
		host.addEventListener('novelive:player-skip', skip)
		signal.addEventListener(
			'abort',
			() => {
				++scheduleId
				clearTimeout(timer)
				textRenderer?.dispose()
				host.removeEventListener('click', click)
				host.removeEventListener('novelive:player-settings', settingsChanged)
				host.removeEventListener('novelive:player-skip', skip)
			},
			{ once: true },
		)
		const playback: PlayerPlayback = {
			progress,
			get state() {
				return structuredClone(state)
			},
			get snapshot() {
				return structuredClone(snapshot)
			},
			thumbnail() {
				const box = overlay.querySelector<HTMLElement>('.nl-player-textbox')
				const bounds = viewport.getBoundingClientRect()
				return renderer.thumbnail(
					box
						? Math.max(
								0,
								(box.getBoundingClientRect().top - bounds.top) / bounds.height,
							)
						: 1,
				)
			},
			async restore(saved: StageSnapshot) {
				const restoredIndex = beats.findIndex(
					(beat) =>
						beat.cue.kind === 'text' &&
						samePosition(beat.cue.position, saved.position),
				)
				if (restoredIndex < 0) throw new Error('存档句子不在当前章节')
				if (busy) throw new Error('舞台正在切换')
				if (signal.aborted) throw new Error('播放已结束')
				setBusy(true)
				++scheduleId
				clearTimeout(timer)
				const previousIndex = index
				index = restoredIndex
				try {
					await restoreStage(saved, lookahead(beats, restoredIndex + 1))
					snapshot = captureSnapshot(
						saved.position,
						{ ...structuredClone(state), text: saved.stage.text },
						[{ restore: 'restart-text' }],
					)
					params.onBeat?.(sourceBeats[index])
					params.onSnapshot?.(structuredClone(snapshot))
					void schedule(beats[index])
				} catch (error) {
					index = previousIndex
					throw error
				} finally {
					setBusy(false)
				}
			},
			stop() {
				if (signal.aborted) return
				controller.abort()
				// 播放结束即暗场：文本与画布都从 DOM 撤下，效果等同旧实现的
				// 整体销毁；渲染器状态由下一轮 play 的 reset 统一清理。
				if (current?.playback === playback) {
					overlay.replaceChildren()
					renderer.app.canvas.remove()
				}
			},
		}
		current = {
			playback,
			stop: () => playback.stop(),
			upcoming: () => lookahead(beats, (index >= 0 ? index : startIndex) + 1),
		}
		await advance()
		return playback
	}

	async function reloadAssets(assetIds?: readonly string[]) {
		if (destroyed) return
		const gen = generation
		assets.invalidate(assetIds)
		const stageIds = stageAssets(state)
		const upcoming = current?.upcoming() ?? []
		await assets.sync(stageIds, upcoming, assetIds)
		if (destroyed || gen !== generation) return
		if (!current || !renderer.app.canvas.isConnected) return
		renderer.complete()
		await renderer.commit(state, assets, [], true)
	}
	return {
		play,
		reloadAssets,
		thumbnail: (visibleHeight = 1) => renderer.thumbnail(visibleHeight),
		async destroy() {
			if (destroyed) return
			destroyed = true
			++generation
			current?.stop()
			assetFailure = () => {}
			element.remove()
			renderer.destroy()
			await assets.destroy()
		},
	}
}
