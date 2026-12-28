import type { Beat, CompiledScene } from '@novelive/format/script'
import type {
	PlaybackMode,
	PlayerSettings,
	SentenceRef,
} from '@novelive/player/contract'
import type { PlaybackProgress } from '@novelive/player/progress'
import {
	applyAudioSettings,
	type ControlFrame,
	type PlayerControlsController,
} from './controller'
import { textPage } from './text-page'

export function sentenceKey(position: SentenceRef) {
	return JSON.stringify([
		position.chapterId,
		position.sceneId,
		position.sentenceId,
	])
}

export function minimalControlsController(
	host: HTMLElement,
	chapterId: string,
	scenes: readonly CompiledScene[],
	mode: PlaybackMode,
	progress: PlaybackProgress,
	signal: AbortSignal,
): PlayerControlsController & {
	rendered(beat: Beat | undefined): void
	settingsApplied: Promise<void>
} {
	const initial = Promise.withResolvers<void>()
	const beats = scenes.flatMap(({ scene, beats }) =>
		beats.map((beat) => ({ sceneId: scene.id, beat })),
	)
	let current: ControlFrame = {
		position: null,
		characters: 0,
		read: false,
		ready: false,
		ended: false,
	}
	const listeners = new Set<() => void>()
	let skipRead = false
	function rendered(beat: Beat | undefined) {
		if (signal.aborted) return
		const index = beats.findIndex((item) => item.beat === beat)
		const item = beats[index]
		const line = item?.beat.line
		const position =
			line?.type === 'text' && line.id && item.sceneId
				? { chapterId, sceneId: item.sceneId, sentenceId: line.id }
				: null
		const read = position ? progress.isRead(position) : false
		current = {
			position,
			read,
			...textPage(host),
			ready: line?.type === 'text',
			scripted: item?.beat.advance.kind !== 'click',
			ended: !item,
		}
		const skipping = String(skipRead && read)
		if (host.dataset.skipping !== skipping) {
			host.dataset.skipping = skipping
			host.dispatchEvent(new Event('novelive:player-settings'))
		}
		for (const listener of listeners) listener()
	}
	const observer = new MutationObserver(() => {
		current = { ...current, ...textPage(host) }
		for (const listener of listeners) listener()
	})
	observer.observe(host, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: [
			'data-page',
			'data-pages',
			'data-revealed',
			'data-text-finished',
		],
	})
	signal.addEventListener(
		'abort',
		() => {
			observer.disconnect()
			listeners.clear()
			initial.resolve()
		},
		{ once: true },
	)
	return {
		rendered,
		mode,
		settingsApplied: initial.promise,
		frame: () => current,
		subscribe(listener) {
			listeners.add(listener)
			return () => {
				listeners.delete(listener)
			}
		},
		advance(skip) {
			if (skip && !current.read) return
			if (skip && current.scripted)
				host.dispatchEvent(new Event('novelive:player-skip'))
			else host.dispatchEvent(new MouseEvent('click', { bubbles: true }))
		},
		applySettings(settings: PlayerSettings) {
			host.style.setProperty('--player-font-size', `${settings.fontSize}px`)
			host.style.setProperty(
				'--player-dialogue-opacity',
				String(settings.dialogueOpacity),
			)
			host.style.setProperty(
				'--player-text-delay',
				`${settings.textMillisecondsPerCharacter}ms`,
			)
			host.dataset.dialogueStyle = settings.dialogueStyle
			host.dataset.characterLighting = String(settings.characterLighting)
			applyAudioSettings(host, settings)
			skipRead = settings.skipRead
			host.dataset.skipping = String(skipRead && current.read)
			host.style.setProperty(
				'--player-auto-multiplier',
				String(settings.autoPlaySpeedMultiplier),
			)
			host.dispatchEvent(new Event('novelive:player-settings'))
			initial.resolve()
		},
	}
}
