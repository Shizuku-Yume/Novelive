import type { CompiledScene } from '@novelive/format/script'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ambienceBuffer } from './ambience'
import { SceneAudio } from './audio'

class Media {
	static opened: Media[] = []
	src = ''
	volume = 1
	paused = true
	loop = false
	constructor() {
		Media.opened.push(this)
	}
	async play() {
		this.paused = false
	}
	pause() {
		this.paused = true
	}
	removeAttribute() {
		this.src = ''
	}
	load() {}
}

class Context {
	static opened: Context[] = []
	state = 'running'
	gains: { value: number }[] = []
	playing = 0
	constructor() {
		Context.opened.push(this)
	}
	createBuffer(_: number, length: number) {
		const samples = new Float32Array(length)
		return { getChannelData: () => samples }
	}
	createGain() {
		const gain = { value: 1 }
		this.gains.push(gain)
		return { gain, connect() {}, disconnect() {} }
	}
	createBufferSource() {
		return {
			connect: (node: unknown) => node,
			start: () => this.playing++,
			stop: () => this.playing--,
			disconnect() {},
		}
	}
	async suspend() {
		this.state = 'suspended'
	}
	async resume() {
		this.state = 'running'
	}
	async close() {
		this.state = 'closed'
	}
}

const scenes = [
	{ scene: { id: 'first' }, audio: { music: 'one', sound: 'rain' } },
	{ scene: { id: 'same' }, audio: { music: 'one', sound: 'wind' } },
	{ scene: { id: 'next' }, audio: { music: 'two', sound: 'wind' } },
	{ scene: { id: 'quiet' } },
] as CompiledScene[]
const urls = { one: 'novelive://cache/a.ogg', two: 'novelive://cache/b.wav' }
let host: HTMLElement
let engine: SceneAudio
const failure = vi.fn()

beforeEach(() => {
	vi.useFakeTimers()
	Media.opened = []
	Context.opened = []
	vi.stubGlobal('Audio', Media)
	vi.stubGlobal('AudioContext', Context)
	vi.stubGlobal(
		'document',
		Object.assign(new EventTarget(), { hidden: false, hasFocus: () => true }),
	)
	vi.stubGlobal(
		'window',
		Object.assign(new EventTarget(), {
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
		}),
	)
	host = { dataset: {} } as HTMLElement
	failure.mockReset()
	engine = new SceneAudio(host, scenes, urls, failure)
})
afterEach(() => {
	engine.stop()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

it('applies mute before opening sources and cancels both lanes immediately even during a fade', async () => {
	host.dataset.muted = 'true'
	host.dataset.ambienceEnabled = 'true'
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(100)
	expect(Media.opened).toHaveLength(0)
	expect(Context.opened).toHaveLength(0)
	host.dataset.muted = 'false'
	engine.settingsChanged()
	await vi.advanceTimersByTimeAsync(300)
	expect(Media.opened[0].volume).toBeGreaterThan(0)
	expect(Context.opened[0].playing).toBe(1)
	engine.enter('next')
	await vi.advanceTimersByTimeAsync(100)
	host.dataset.muted = 'true'
	engine.settingsChanged()
	expect(Media.opened.map((m) => [m.paused, m.src])).toEqual([
		[true, ''],
		[true, ''],
	])
	expect(Context.opened[0]).toMatchObject({ playing: 0, state: 'closed' })
	expect(vi.getTimerCount()).toBe(0)
})

it('keeps the same loop across scenes, crossfades different tracks, and retires to silence', async () => {
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(900)
	const first = Media.opened[0]
	expect(first).toMatchObject({ loop: true, src: urls.one, paused: false })
	const full = first.volume
	engine.enter('same')
	await vi.advanceTimersByTimeAsync(100)
	expect(Media.opened).toEqual([first])
	expect(Context.opened).toHaveLength(0)
	engine.enter('next')
	await vi.advanceTimersByTimeAsync(400)
	const second = Media.opened[1]
	expect(first.volume).toBeGreaterThan(0)
	expect(second.volume).toBeGreaterThan(0)
	expect(first.volume + second.volume).toBeCloseTo(full)
	await vi.advanceTimersByTimeAsync(500)
	expect(first.src).toBe('')
	expect(second.src).toBe(urls.two)
	engine.enter('quiet')
	await vi.advanceTimersByTimeAsync(900)
	expect(second.src).toBe('')
	expect(vi.getTimerCount()).toBe(0)
})

it('keeps the outgoing track audible until a slow replacement starts, then fades in sync', async () => {
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(900)
	const first = Media.opened[0]
	const full = first.volume
	const pending = Promise.withResolvers<void>()
	vi.spyOn(Media.prototype, 'play').mockReturnValueOnce(pending.promise)
	engine.enter('next')
	await vi.advanceTimersByTimeAsync(2000)
	const second = Media.opened[1]
	expect(first).toMatchObject({ paused: false, volume: full, src: urls.one })
	expect(second.volume).toBe(0)
	pending.resolve()
	await vi.advanceTimersByTimeAsync(400)
	expect(first.volume).toBeCloseTo(full / 2)
	expect(second.volume).toBeCloseTo(full / 2)
	await vi.advanceTimersByTimeAsync(500)
	expect(first.src).toBe('')
	expect(second.volume).toBe(full)
})

it('releases the outgoing loop and pending source if replacement playback fails or is cancelled', async () => {
	for (const cancel of [false, true]) {
		engine.enter('first')
		await vi.advanceTimersByTimeAsync(900)
		const pending = Promise.withResolvers<void>()
		vi.spyOn(Media.prototype, 'play').mockReturnValueOnce(pending.promise)
		engine.enter('next')
		await vi.advanceTimersByTimeAsync(1000)
		if (cancel) engine.stop()
		pending.reject(new DOMException('unavailable', 'NotSupportedError'))
		await vi.advanceTimersByTimeAsync(1000)
		expect(Media.opened.every((m) => m.paused && !m.src)).toBe(true)
		expect(failure).toHaveBeenCalledTimes(1)
		expect(vi.getTimerCount()).toBe(0)
	}
})
it('silences menus and hidden documents independently, then resumes without duplicating loops', async () => {
	host.dataset.ambienceEnabled = 'true'
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(900)
	const media = Media.opened[0]
	const context = Context.opened[0]
	host.dataset.paused = 'true'
	engine.settingsChanged()
	expect(media.paused).toBe(true)
	expect(context.gains[0].value).toBe(0)
	Object.assign(document, { hidden: true })
	document.dispatchEvent(new Event('visibilitychange'))
	host.dataset.paused = 'false'
	engine.settingsChanged()
	await vi.advanceTimersByTimeAsync(100)
	expect(media.paused).toBe(true)
	Object.assign(document, { hidden: false })
	document.dispatchEvent(new Event('visibilitychange'))
	await vi.advanceTimersByTimeAsync(900)
	expect(media.paused).toBe(false)
	expect(Media.opened).toHaveLength(1)
	expect(context.gains[0].value).toBeGreaterThan(0)
	expect(context.playing).toBe(1)
	const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
	window.dispatchEvent(new Event('blur'))
	expect(media.paused).toBe(true)
	expect(context.gains[0].value).toBe(0)
	focus.mockReturnValue(true)
	window.dispatchEvent(new Event('focus'))
	await vi.advanceTimersByTimeAsync(900)
	expect(media.paused).toBe(false)
	expect(context.playing).toBe(1)
	Object.assign(document, { hidden: true })
	document.dispatchEvent(new Event('visibilitychange'))
	expect(media.paused).toBe(true)
	expect(context.gains[0].value).toBe(0)
})

it('skips over intermediate cues and discards stale media promises and activation listeners', async () => {
	const pending = Promise.withResolvers<void>()
	vi.spyOn(Media.prototype, 'play')
		.mockReturnValueOnce(pending.promise)
		.mockRejectedValueOnce(new DOMException('gesture', 'NotAllowedError'))
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(100)
	host.dataset.skipping = 'true'
	engine.settingsChanged()
	engine.enter('same')
	engine.enter('quiet')
	engine.enter('next')
	await vi.advanceTimersByTimeAsync(100)
	expect(Media.opened.map((m) => m.src)).toEqual([''])
	pending.reject(new DOMException('stale', 'AbortError'))
	host.dataset.skipping = 'false'
	engine.settingsChanged()
	await vi.advanceTimersByTimeAsync(100)
	expect(Media.opened[1].src).toBe(urls.two)
	document.dispatchEvent(new Event('pointerdown'))
	await vi.advanceTimersByTimeAsync(900)
	expect(Media.opened[1].volume).toBeGreaterThan(0)
	engine.stop()
	document.dispatchEvent(new Event('keydown'))
	expect(Media.opened[1].paused).toBe(true)
	expect(failure).not.toHaveBeenCalled()
})

it('refuses non-cache URLs and reports decoding failures without stopping ambience', async () => {
	host.dataset.ambienceEnabled = 'true'
	engine = new SceneAudio(
		host,
		scenes,
		{ ...urls, one: 'https://invalid.example/file' },
		failure,
	)
	engine.enter('first')
	await vi.advanceTimersByTimeAsync(100)
	expect(Media.opened).toHaveLength(0)
	expect(failure).toHaveBeenCalledOnce()
	vi.spyOn(Media.prototype, 'play').mockRejectedValueOnce(
		new DOMException('decode', 'NotSupportedError'),
	)
	engine.enter('next')
	await vi.advanceTimersByTimeAsync(1000)
	expect(failure).toHaveBeenCalledTimes(2)
	expect(Media.opened[0].src).toBe('')
	expect(Context.opened[0].playing).toBe(1)
})

it('keeps seeded loops quiet with no seam spike, with distinct noise spectra and dynamics', () => {
	const context = new Context() as unknown as AudioContext
	const spectra = new Set<number>()
	for (const sound of ['rain', 'wind', 'crowd', 'fire', 'insects'] as const) {
		const samples = ambienceBuffer(context, sound).getChannelData(0)
		let power = 0
		let peak = 0
		let difference = 0
		let last = samples[samples.length - 1]
		expect(Math.abs(samples[0] - last)).toBeLessThan(0.012)
		for (const value of samples) {
			power += value * value
			peak = Math.max(peak, Math.abs(value))
			difference += (value - last) ** 2
			last = value
		}
		const rms = Math.sqrt(power / samples.length)
		expect(peak).toBeLessThanOrEqual(0.25)
		expect(rms).toBeGreaterThan(0.005)
		expect(rms).toBeLessThan(0.025)
		spectra.add(Math.round((100 * difference) / power))
	}
	expect(spectra.size).toBe(5)
})
