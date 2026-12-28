import type { AmbientSound, CompiledScene } from '@novelive/format/script'
import { playerPlaybackDefaults } from '../contract/playback'
import { ambienceBuffer } from './ambience'

const fadeMs = 800
const musicLevel = 0.24

interface Voice {
	level(value: number): void
	play(): Promise<void>
	pause(): void
	release(): void
}

function track(url: string, failed: (error: unknown) => void): Voice {
	if (!url?.startsWith('novelive://cache/')) throw new Error('配乐资源不可用')
	const media = new Audio()
	media.volume = 0
	media.loop = true
	media.onerror = () => failed(media.error)
	media.src = url
	return {
		level(value) {
			media.volume = musicLevel * value
		},
		play: () => media.play(),
		pause: () => media.pause(),
		release() {
			media.onerror = null
			media.pause()
			media.removeAttribute('src')
			media.load()
		},
	}
}

function ambience(sound: AmbientSound, context: AudioContext): Voice {
	const source = context.createBufferSource()
	source.buffer = ambienceBuffer(context, sound)
	source.loop = true
	const output = context.createGain()
	output.gain.value = 0
	source.connect(output).connect(context.destination)
	source.start()
	return {
		level(value) {
			output.gain.value = value
		},
		play: () => context.resume(),
		pause() {
			output.gain.value = 0
		},
		release() {
			source.stop()
			source.disconnect()
			output.disconnect()
		},
	}
}

/** Only the current voice and one fading tail can be live. A pending play
 * never becomes a tail, even if Chromium resolves it after cancellation. */
class Channel<Key extends string> {
	private key?: Key
	private current?: Voice
	private tail?: Voice
	private volume = 0
	private timer?: number
	private tailVolume = 0
	private activation?: AbortController
	private attempt = 0
	private paused = false

	constructor(
		private readonly create: (
			key: Key,
			failed: (error: unknown) => void,
		) => Voice,
		private readonly failed?: (error: unknown) => void,
	) {}

	private cancel() {
		this.attempt++
		this.activation?.abort()
		window.clearInterval(this.timer)
		this.tail?.release()
		this.tail = undefined
	}

	stop() {
		this.cancel()
		this.current?.release()
		this.current = undefined
		this.key = undefined
		this.volume = 0
		this.paused = false
	}

	pause() {
		if (this.paused) return
		this.cancel()
		this.current?.pause()
		this.paused = true
	}

	private fade() {
		const start = performance.now()
		this.timer = window.setInterval(() => {
			const t = Math.min(1, (performance.now() - start) / fadeMs)
			this.volume = t
			this.current?.level(t)
			this.tail?.level(this.tailVolume * (1 - t))
			if (t === 1) {
				window.clearInterval(this.timer)
				this.tail?.release()
				this.tail = undefined
			}
		}, 25)
	}

	private async start(voice: Voice) {
		const attempt = ++this.attempt
		try {
			await voice.play()
			// A slow decoder must not start the outgoing fade before the new
			// loop can contribute to the mix. Both gains share one clock.
			if (attempt === this.attempt) this.fade()
		} catch (error) {
			if (attempt !== this.attempt) return
			if (error instanceof DOMException && error.name === 'NotAllowedError') {
				this.cancel()
				const activation = new AbortController()
				this.activation = activation
				const resume = () => {
					activation.abort()
					void this.start(voice)
				}
				for (const type of ['pointerdown', 'keydown'])
					document.addEventListener(type, resume, { signal: activation.signal })
			} else this.fail(error)
		}
	}

	private fail(error: unknown) {
		this.stop()
		this.failed?.(error)
	}

	select(key?: Key) {
		if (key === this.key) {
			if (this.paused && this.current) {
				this.current.level(0)
				this.volume = 0
				void this.start(this.current)
			}
			this.paused = false
			return
		}
		this.cancel()
		if (this.current && this.volume && !this.paused) {
			this.tail = this.current
			this.tailVolume = this.volume
		} else this.current?.release()
		this.current = undefined
		this.volume = 0
		this.key = key
		this.paused = false
		if (!key) {
			if (this.tail) this.fade()
			return
		}
		try {
			const voice = this.create(key, (error) => {
				if (this.current === voice) this.fail(error)
			})
			this.current = voice
			void this.start(voice)
		} catch (error) {
			this.fail(error)
		}
	}
}

export class SceneAudio {
	private context?: AudioContext
	private readonly music: Channel<string>
	private readonly sound: Channel<AmbientSound>
	private sceneId?: string
	private cue?: CompiledScene['audio']
	private pending?: number
	private events?: AbortController

	constructor(
		private readonly host: HTMLElement,
		private readonly scenes: readonly CompiledScene[],
		urls?: Record<string, string>,
		failed?: (error: unknown) => void,
	) {
		this.music = new Channel((id, fail) => {
			if (!urls || !Object.hasOwn(urls, id)) throw new Error('配乐资源不可用')
			return track(urls[id], fail)
		}, failed)
		this.sound = new Channel((sound) => {
			this.context ??= new AudioContext()
			return ambience(sound, this.context)
		}, failed)
	}

	enter(sceneId: string) {
		if (sceneId === this.sceneId) return
		if (!this.events) {
			this.events = new AbortController()
			const { signal } = this.events
			const refresh = () => this.settingsChanged()
			document.addEventListener('visibilitychange', refresh, { signal })
			// A desktop window can lose focus while Chromium still reports it visible.
			window.addEventListener('blur', refresh, { signal })
			window.addEventListener('focus', refresh, { signal })
			// A blocked AudioContext.resume() stays pending until a gesture.
			const activate = () => {
				if (this.context?.state === 'suspended' && !this.paused())
					void this.context.resume()
			}
			for (const type of ['pointerdown', 'keydown'])
				document.addEventListener(type, activate, { signal })
		}
		this.sceneId = sceneId
		this.cue = this.scenes.find(({ scene }) => scene.id === sceneId)?.audio
		this.settingsChanged()
	}

	private paused() {
		return (
			document.hidden ||
			!document.hasFocus() ||
			this.host.dataset.paused === 'true'
		)
	}

	settingsChanged() {
		if (!this.sceneId) return
		clearTimeout(this.pending)
		const { muted, skipping, musicEnabled, ambienceEnabled } = this.host.dataset
		const silent = muted === 'true' || skipping === 'true'
		const music =
			!silent &&
			(musicEnabled === undefined
				? playerPlaybackDefaults.musicEnabled
				: musicEnabled === 'true')
		const sound =
			!silent &&
			(ambienceEnabled === undefined
				? playerPlaybackDefaults.ambienceEnabled
				: ambienceEnabled === 'true')
		if (!music) this.music.stop()
		if (!sound) this.stopAmbience()
		if (this.paused()) {
			this.music.pause()
			this.sound.pause()
			if (this.context?.state === 'running') void this.context.suspend()
			return
		}
		// First let the host report skip state and render the beat. In particular,
		// don't synthesize buffers for scenes passed over by immediate advance.
		if (music || sound)
			this.pending = window.setTimeout(() => {
				if (music) this.music.select(this.cue?.music)
				if (sound) this.sound.select(this.cue?.sound)
			}, 0)
	}

	stop() {
		clearTimeout(this.pending)
		this.events?.abort()
		this.events = undefined
		this.sceneId = undefined
		this.cue = undefined
		this.music.stop()
		this.stopAmbience()
	}

	private stopAmbience() {
		this.sound.stop()
		void this.context?.close()
		this.context = undefined
	}
}
