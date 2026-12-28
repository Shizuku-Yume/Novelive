import { playerProgressRequest } from '@novelive/creator/contract'
import { compileScript } from '@novelive/format/script'
import { PlaybackProgress } from '@novelive/player/progress'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { StageSnapshot } from '../../packages/player/src/contract'
import { AssetWindow } from '../../packages/player/src/stage/assets'
import {
	mountPlayerStage,
	type PlaybackParams,
} from '../../packages/player/src/stage/index'
import { PixiStage } from '../../packages/player/src/stage/renderer'
import { mountText } from '../../packages/player/src/text'
import { minimalControlsController } from '../../packages/ui/src/features/playback/minimal-controller'
import { waitingForReadingClick } from '../../packages/ui/src/features/player/controls/reading-title'
import { context } from '../fixtures/script/context'

vi.mock('../../packages/player/src/stage/renderer', () => ({
	PixiStage: class {
		app = { canvas: { isConnected: true, remove() {}, style: {} } }
		async mount() {}
		reset() {}
		complete() {}
		async commit() {}
		destroy() {}
	},
}))
vi.mock('../../packages/player/src/stage/assets', () => ({
	AssetWindow: class {
		async sync() {}
		invalidate() {}
		async destroy() {}
	},
	lookahead: () => [],
}))
vi.mock('../../packages/player/src/text', () => ({
	mountText: vi.fn(() => ({
		finished: Promise.resolve(),
		click: () => false,
		dispose: vi.fn(),
	})),
}))

class Element extends EventTarget {
	className = ''
	textContent = ''
	dataset = {}
	style = { getPropertyValue: () => '' }
	append() {}
	replaceChildren() {}
	remove() {}
	querySelector() {
		return null
	}
	getBoundingClientRect() {
		return { top: 0, bottom: 540, height: 540 }
	}
}

beforeEach(() => {
	vi.mocked(mountText).mockImplementation(() => ({
		finished: Promise.resolve(),
		click: () => false,
		dispose: vi.fn(),
	}))
	vi.stubGlobal('document', { createElement: () => new Element() })
	vi.stubGlobal(
		'MutationObserver',
		class {
			observe() {}
			disconnect() {}
		},
	)
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			disconnect() {}
		},
	)
})
afterEach(() => {
	vi.restoreAllMocks()
	vi.clearAllMocks()
	vi.unstubAllGlobals()
})

function fixture() {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n@bg room/dusk transition none\n@show traveler/coat/calm center\n: First #0001\n@move center left duration 0.01\n: Second #0002\n: Third #0003',
		{ ...context, paragraphIds: ['p0001'], sceneIds: ['aaaabbbb'] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	return compiled.scenes
}
const position = {
	chapterId: 'chapter',
	sceneId: 'aaaabbbb',
	sentenceId: '0002',
}
const resources = { resolveAsset: (id: string) => id }

async function mount(
	host: HTMLElement,
	scenes: ReturnType<typeof fixture>,
	signal: AbortSignal,
	params: Partial<PlaybackParams> = {},
) {
	const stage = await mountPlayerStage(host, resources)
	signal.addEventListener('abort', () => void stage.destroy(), { once: true })
	return stage.play({
		scenes,
		onError: vi.fn(),
		onAssetFailure: vi.fn(),
		...params,
	})
}

it('preserves main custom-mark styling and viewport metrics when mounting stage text', async () => {
	const abort = new AbortController()
	const customMarks = { accent: { css: 'font-size: 42px', perChar: true } }
	await mount(
		new Element() as unknown as HTMLElement,
		fixture(),
		abort.signal,
		{
			customMarks,
		},
	)
	expect(mountText).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining({
			customMarks,
			viewport: {
				element: expect.anything(),
				textHeight: expect.any(Function),
			},
		}),
	)
	abort.abort()
})

it('keeps the reveal in its own click and restores the note without inventing a speaker', async () => {
	const compiled = compileScript(
		[
			'scene 夜',
			'source p0001',
			': 信上写着： #d19c',
			': {form letter}我到了。{/form} #aa40',
			': {form signature}小林。{/form} #42f1',
			': {form announcement}第二幕{/form} #0010',
			': 小林。 #0011',
		].join('\n'),
		{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const abort = new AbortController()
	const host = new Element()
	const player = await mount(
		host as unknown as HTMLElement,
		compiled.scenes,
		abort.signal,
		{
			chapterId: position.chapterId,
		},
	)
	const advance = async (id: string) => {
		host.dispatchEvent(new Event('click'))
		await vi.waitFor(() =>
			expect(player?.snapshot?.position.sentenceId).toBe(id),
		)
	}
	await advance('aa40')
	const note = player?.snapshot
	if (!note || !player) throw new Error('Missing letter snapshot')
	expect(note.stage.text).toMatchObject({
		kind: 'narration',
		content: [
			{ type: 'open', name: 'form', argument: 'letter' },
			{ type: 'text', text: '我到了。' },
			{ type: 'close', name: 'form' },
		],
	})
	await advance('42f1')
	expect(player.snapshot?.stage.text?.content[0]).toMatchObject({
		argument: 'signature',
	})
	await advance('0010')
	expect(player.snapshot?.stage.text?.content[0]).toMatchObject({
		argument: 'announcement',
	})
	await advance('0011')
	expect(player.snapshot?.stage.text?.content).toEqual([
		{ type: 'text', text: '小林。' },
	])
	await player.restore(note)
	expect(mountText).toHaveBeenLastCalledWith(
		expect.anything(),
		note.stage.text?.content,
		expect.objectContaining({ auto: false }),
	)
	await advance('42f1')
	abort.abort()
})

it('does not install a blank opening for empty preview history before the first background fade', async () => {
	const scenes = fixture()
	scenes[0].beats[0].actions[0].args = { transition: 'fade', duration: 0.5 }
	const commit = vi.spyOn(PixiStage.prototype, 'commit')
	const abort = new AbortController()
	const ordinary = await mount(
		new Element() as unknown as HTMLElement,
		scenes,
		abort.signal,
		{},
	)
	expect(commit).toHaveBeenCalledTimes(1)
	commit.mockClear()
	const preview = await mount(
		new Element() as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			initialActions: [],
		},
	)
	expect(commit).toHaveBeenCalledTimes(1)
	expect(commit.mock.calls[0][3]).toBe(false)
	expect(preview?.state).toEqual(ordinary?.state)
	abort.abort()
})

it('starts at the requested sentence, reconstructs prior state, and delivers original beats and canonical snapshots', async () => {
	const host = new Element()
	const abort = new AbortController()
	const scenes = fixture()
	const rendered = vi.fn()
	const snapshots = vi.fn()
	const player = await mount(
		host as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			onBeat: rendered,
			start: position,
			onSnapshot: snapshots,
		},
	)
	expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[1])
	expect(player?.state.background?.assetId).toBe('room/dusk')
	expect(player?.state.sprites.center?.transform.x).toBe(240)
	expect(snapshots.mock.calls[0][0]).toMatchObject({
		position,
		active: [{ restore: 'skip-relative' }, { restore: 'restart-text' }],
	})
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() =>
		expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[2]),
	)
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() => expect(rendered).toHaveBeenLastCalledWith(undefined))
	expect(snapshots).toHaveBeenCalledTimes(2)
	abort.abort()
})

it('keeps the final text page until leaving the stage when the host supplies the ending', async () => {
	const abort = new AbortController()
	const host = new Element()
	const rendered = vi.fn()
	const snapshots = vi.fn()
	await mount(host as unknown as HTMLElement, fixture(), abort.signal, {
		start: { ...position, sentenceId: '0003' },
		endText: null,
		onBeat: rendered,
		onSnapshot: snapshots,
	})
	const text = vi.mocked(mountText).mock.results.at(-1)?.value
	host.dispatchEvent(new Event('click'))
	expect(rendered).toHaveBeenLastCalledWith(undefined)
	expect(snapshots).toHaveBeenCalledOnce()
	expect(text.dispose).not.toHaveBeenCalled()
	abort.abort()
	expect(text.dispose).toHaveBeenCalledOnce()
})

it('restores the same final page after a trailing wait and stage direction', async () => {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n@show traveler/coat/calm center\n: Last #0001\n@wait #0002\n@move center left duration 0.01',
		{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const abort = new AbortController()
	const host = new Element()
	const rendered = vi.fn()
	const player = await mount(
		host as unknown as HTMLElement,
		compiled.scenes,
		abort.signal,
		{ endText: null, onBeat: rendered },
	)
	const text = vi.mocked(mountText).mock.results[0].value
	const overlay = vi.mocked(mountText).mock.calls[0][2]?.viewport?.element
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() => expect(overlay?.inert).toBe(true))
	expect(player.state.text).toBeNull()
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() => expect(rendered).toHaveBeenLastCalledWith(undefined))
	expect(player.state.sprites.center?.transform.x).toBe(240)
	expect(overlay?.inert).toBe(false)
	expect(text.dispose).not.toHaveBeenCalled()
	expect(mountText).toHaveBeenCalledOnce()
	expect(player.progress.history.entries).toHaveLength(1)
	abort.abort()
})

it('publishes the new canonical save and history while its move is still animating', async () => {
	const elements = vi.spyOn(document, 'createElement')
	const host = new Element()
	const abort = new AbortController()
	const scenes = fixture()
	const snapshots = vi.fn()
	const rendered = vi.fn()
	const player = await mount(
		host as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			onBeat: rendered,
			chapterId: 'chapter',
			onSnapshot: snapshots,
		},
	)
	const animation = Promise.withResolvers<void>()
	vi.spyOn(PixiStage.prototype, 'commit').mockReturnValueOnce(animation.promise)
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2))
	expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[1])
	const saved = snapshots.mock.calls[1][0] as StageSnapshot
	const stage = elements.mock.results.find(
		({ value }) => value.className === 'nl-player-stage',
	)?.value
	expect(stage?.ariaBusy).toBe('true')
	expect(saved.position).toEqual(position)
	expect(saved.stage.sprites.center?.transform.x).toBe(240)
	expect(saved.active).toEqual([
		{ restore: 'skip-relative' },
		{ restore: 'restart-text' },
	])
	expect(player?.snapshot).toEqual(saved)
	expect(player?.progress.history.entries).toHaveLength(2)
	expect(player?.progress.history.entries.at(-1)).toEqual(saved)
	const complete = vi
		.spyOn(PixiStage.prototype, 'complete')
		.mockImplementation(() => animation.resolve())
	host.dispatchEvent(new Event('click'))
	expect(complete).toHaveBeenCalledOnce()
	await vi.waitFor(() => expect(stage?.ariaBusy).toBe('false'))
	expect(rendered).toHaveBeenCalledTimes(2)
	expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[1])
	expect(player?.progress.history.entries).toHaveLength(2)
	await player?.restore(saved)
	expect(player?.state).toEqual(saved.stage)
	abort.abort()
})

it('captures the live unfinished performances on a save and replays only state directions on restore', async () => {
	const host = new Element()
	const abort = new AbortController()
	const scenes = fixture()
	const snapshots = vi.fn()
	const player = await mount(
		host as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			chapterId: 'chapter',
			onSnapshot: snapshots,
		},
	)
	const first = snapshots.mock.calls[0][0] as StageSnapshot
	expect(first.active).toEqual([
		{
			restore: 'replay-state',
			action: expect.objectContaining({ name: 'bg' }),
		},
		{
			restore: 'replay-state',
			action: expect.objectContaining({ name: 'show' }),
		},
		{ restore: 'restart-text' },
	])
	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() => expect(snapshots).toHaveBeenCalledTimes(2))
	const second = snapshots.mock.calls[1][0] as StageSnapshot
	expect(second.active).toEqual([
		{ restore: 'skip-relative' },
		{ restore: 'restart-text' },
	])
	const commit = vi.spyOn(PixiStage.prototype, 'commit')
	await player?.restore(first)
	const replayed = commit.mock.calls.map((call) => call[2] ?? [])
	expect(replayed).toContainEqual([expect.objectContaining({ name: 'bg' })])
	expect(replayed).toContainEqual([expect.objectContaining({ name: 'show' })])
	commit.mockClear()
	await player?.restore(second)
	expect(commit.mock.calls.every((call) => !(call[2] ?? []).length)).toBe(true)
	expect(player?.state).toEqual(second.stage)
	abort.abort()
})

it('prefers restored position over start, replays saved state, and does not rerun the sentence move', async () => {
	const scenes = fixture()
	const abort = new AbortController()
	const original = await mount(
		new Element() as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			chapterId: 'chapter',
		},
	)
	const saved = structuredClone(original?.snapshot) as StageSnapshot
	saved.position = position
	const sprite = saved.stage.sprites.center
	if (!sprite) throw new Error('Missing fixture portrait')
	sprite.transform.x = 123
	saved.active = [
		{
			restore: 'replay-state',
			action: {
				type: 'action',
				name: 'filter',
				args: { effect: 'brightness', value: 0.5 },
				assets: [],
				line: 1,
				col: 1,
			},
		},
	]
	const rendered = vi.fn()
	const snapshots = vi.fn()
	const player = await mount(
		new Element() as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			onBeat: rendered,
			chapterId: 'chapter',
			restore: saved,
			start: { ...position, sentenceId: '0003' },
			onSnapshot: snapshots,
		},
	)
	expect(player?.state.sprites.center?.transform.x).toBe(123)
	expect(player?.state.filter).toEqual({ effect: 'brightness', value: 0.5 })
	expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[1])
	expect(snapshots.mock.calls[0][0].position).toEqual(position)
	expect(mountText).toHaveBeenLastCalledWith(
		expect.anything(),
		saved.stage.text.content,
		expect.objectContaining({ auto: false }),
	)
	abort.abort()
})

it('keeps an identity hidden through replay and loading, not past its reveal or into another chapter', async () => {
	const compiled = compileScript(
		`scene 路口
source p0001
@show traveler/coat/calm center
@shadow traveler on
: 灯下。 #0001
@face traveler/smile
@move center left
: 灯下。 #0002
@shadow traveler off
: 灯下。 #0003`,
		{
			...context,
			paragraphIds: ['p0001'],
			sceneIds: [position.sceneId],
			playback: true,
		},
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const stage = await mountPlayerStage(
		new Element() as unknown as HTMLElement,
		resources,
	)
	const params = {
		scenes: compiled.scenes,
		chapterId: position.chapterId,
		onAssetFailure: vi.fn(),
		onError: vi.fn(),
	}
	try {
		const player = await stage.play({ ...params, start: position })
		const saved = player.snapshot
		if (!saved) throw new Error('Missing save')
		expect(saved.stage.sprites.center).toMatchObject({
			shadow: true,
			assetId: 'traveler/coat/smile',
			transform: { x: 240 },
		})
		expect(
			playerProgressRequest.check({
				operation: 'saveSlot',
				workId: 'work',
				slot: { kind: 'quick' },
				snapshot: saved,
				rect: { x: 0, y: 0, width: 960, height: 540 },
			}),
		).toBe(true)
		const reveal = await stage.play({
			...params,
			start: { ...position, sentenceId: '0003' },
			progress: player.progress,
		})
		expect(reveal.state.sprites.center?.shadow).toBeUndefined()
		const previous = reveal.progress.rollback()
		if (!previous) throw new Error('Missing history')
		await reveal.restore(previous)
		expect(reveal.state).toEqual(saved.stage)
		const loaded = await stage.play({
			...params,
			restore: JSON.parse(JSON.stringify(saved)),
		})
		expect(loaded.state).toEqual(saved.stage)
		const next = await stage.play({
			...params,
			chapterId: 'next',
			scenes: fixture(),
		})
		expect(next.state.sprites.center?.assetId).toBe('traveler/coat/calm')
		expect(next.state.sprites.center?.shadow).toBeUndefined()
	} finally {
		await stage.destroy()
	}
})

it('reconstructs carried CG, cast and prior zoom on seek and restore without replaying the impact', async () => {
	const compiled = compileScript(
		[
			'scene 入夜',
			'source p0001',
			'@bg room/dusk transition none',
			'@show traveler/coat/calm left',
			'@zoom 1.12 target center',
			': 你来了。 #0001',
			'@zoom 1.4 target left',
			'@shake strength 0.5 duration 0.2',
			': 别动。 #0002',
			'@zoom 1.12 target center',
			'@cg cg-window',
			': 窗边有影子。 #0003',
			'scene 窗边',
			'source p0002',
			': 是风。 #0004',
			'@bg room/night transition none',
			': 天黑了。 #0005',
			'scene 街口',
			'source p0003',
			'@bg street/day transition none',
			': 天亮了。 #0006',
		].join('\n'),
		{
			...context,
			paragraphIds: ['p0001', 'p0002', 'p0003'],
			sceneIds: ['aaaabbbb', 'ccccdddd', 'eeeeffff'],
			assets: [
				...context.assets,
				{
					...context.assets[0],
					id: 'street/day',
					path: 'assets/street/day.webp',
				},
			],
		},
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const host = new Element()
	const stage = await mountPlayerStage(
		host as unknown as HTMLElement,
		resources,
	)
	const params = {
		scenes: compiled.scenes,
		chapterId: 'chapter',
		onAssetFailure: vi.fn(),
		onError: vi.fn(),
	}
	const player = await stage.play(params)
	const advance = async (sentenceId: string) => {
		host.dispatchEvent(new Event('click'))
		await vi.waitFor(() =>
			expect(player.snapshot?.position.sentenceId).toBe(sentenceId),
		)
	}
	const prior = player.state.camera.zoom
	expect(prior).toEqual({ scale: 1.12, target: 'center' })
	await advance('0002')
	const saved = player.snapshot
	if (!saved) throw new Error('Missing save')
	expect(saved.stage.camera.zoom).toEqual({ scale: 1.4, target: 'left' })
	await advance('0003')
	await advance('0004')
	expect(player.state.cg).toBe('cg-window')
	expect(player.state.camera.zoom).toEqual(prior)
	await advance('0005')
	expect(player.state.cg).toBeNull()
	expect(player.state.sprites.left?.assetId).toBe('traveler/coat/calm')
	await advance('0006')
	expect(player.state.sprites).toEqual({})
	expect(player.state.background?.assetId).toBe('street/day')
	const history = player.progress.history.entries
	const commit = vi.spyOn(PixiStage.prototype, 'commit')
	for (const entry of history.slice(1)) {
		const inspection = await stage.play({
			...params,
			inspect: true,
			start: entry.position,
			progress: player.progress,
		})
		expect(inspection.state).toEqual(entry.stage)
		expect(commit.mock.calls.at(-1)?.[3]).toBe(true)
	}
	expect(player.progress.history.entries).toEqual(history)
	commit.mockClear()
	const restored = await stage.play({
		...params,
		restore: JSON.parse(JSON.stringify(saved)),
	})
	expect(restored.state).toEqual(saved.stage)
	expect(
		commit.mock.calls.flatMap(
			([, , actions]) => actions?.map((a) => a.name) ?? [],
		),
	).toEqual(['zoom'])
	await stage.destroy()
})

it('only admits title preview at a settled, manually advanced reading beat', () => {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n: First cont #0001\n@wait 2 #0002\n@caption Night #0003\n: Last #0004',
		{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const abort = new AbortController()
	const controls = minimalControlsController(
		new Element() as unknown as HTMLElement,
		position.chapterId,
		compiled.scenes,
		'main',
		new PlaybackProgress(() => 0),
		abort.signal,
	)
	const available = compiled.scenes[0].beats.map((beat) => {
		controls.rendered(beat)
		return waitingForReadingClick(
			controls.frame(),
			position.chapterId,
			false,
			false,
		)
	})
	expect(available).toEqual([false, false, false, true])
	const last = controls.frame()
	expect(waitingForReadingClick(last, position.chapterId, true, false)).toBe(
		false,
	)
	expect(waitingForReadingClick(last, position.chapterId, false, true)).toBe(
		false,
	)
	expect(
		waitingForReadingClick(
			{ ...last, pageReady: false },
			position.chapterId,
			false,
			false,
		),
	).toBe(false)
	abort.abort()
})

it('includes waits only for segment replay, not inspection or saved progress', async () => {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n@zoom 1.2 target left\n: First #0001\n@wait 0.2 #0003\n@shake\n: Second #0002\n: Third #0004',
		{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const host = new Element()
	const stage = await mountPlayerStage(
		host as unknown as HTMLElement,
		resources,
	)
	const params = {
		scenes: compiled.scenes,
		start: position,
		includeLeadingWaits: true,
		onAssetFailure: vi.fn(),
		onError: vi.fn(),
	}
	vi.useFakeTimers()
	try {
		const reader = await stage.play({ ...params, includeLeadingWaits: false })
		expect(reader.snapshot?.position).toEqual(position)
		const replay = await stage.play(params)
		expect(replay.state.camera.zoom.scale).toBe(1.2)
		expect(replay.snapshot).toBeNull()
		await vi.advanceTimersByTimeAsync(200)
		const saved = replay.snapshot
		expect(saved?.position).toEqual(position)
		if (!saved) throw new Error('Missing save')
		const inspect = await stage.play({ ...params, inspect: true })
		host.dispatchEvent(new Event('click'))
		await vi.advanceTimersByTimeAsync(500)
		expect(inspect.snapshot?.position).toEqual(position)
		const restored = await stage.play({ ...params, restore: saved })
		expect(restored.snapshot?.position).toEqual(position)
	} finally {
		vi.useRealTimers()
		await stage.destroy()
	}
})

it('starts audio at the leading wait, seeks directly to saved scenes and never voices inspection or cancelled playback', async () => {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n: First #0001\nscene 晨\nsource p0002\n@wait 0.2 #0003\n: Second #0002',
		{
			...context,
			paragraphIds: ['p0001', 'p0002'],
			sceneIds: ['ccccdddd', position.sceneId],
		},
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const host = new Element()
	const stage = await mountPlayerStage(
		host as unknown as HTMLElement,
		resources,
	)
	const opened: string[] = []
	const released: string[] = []
	vi.useFakeTimers()
	vi.stubGlobal(
		'window',
		Object.assign(new EventTarget(), {
			setTimeout,
			clearTimeout,
			setInterval,
			clearInterval,
		}),
	)
	vi.stubGlobal(
		'document',
		Object.assign(new EventTarget(), {
			createElement: () => new Element(),
			hasFocus: () => true,
		}),
	)
	vi.stubGlobal(
		'Audio',
		class {
			src = ''
			async play() {
				opened.push(this.src)
			}
			pause() {}
			removeAttribute() {
				released.push(this.src)
			}
			load() {}
		},
	)
	const music = {
		night: 'novelive://cache/night.wav',
		morning: 'novelive://cache/morning.wav',
	}
	const params = {
		scenes: compiled.scenes.map((scene, index) => ({
			...scene,
			audio: { music: index ? 'morning' : 'night' },
		})),
		music,
		chapterId: position.chapterId,
		onAssetFailure: vi.fn(),
		onError: vi.fn(),
	}
	try {
		const replay = await stage.play({
			...params,
			start: position,
			includeLeadingWaits: true,
		})
		await vi.advanceTimersByTimeAsync(50)
		expect(replay.snapshot).toBeNull()
		expect(opened).toEqual([music.morning])
		await vi.advanceTimersByTimeAsync(200)
		const saved = replay.snapshot
		if (!saved) throw new Error('Missing save')
		expect(opened).toEqual([music.morning])
		await stage.play({ ...params, inspect: true })
		await vi.advanceTimersByTimeAsync(50)
		await stage.play({ ...params, silent: true })
		await vi.advanceTimersByTimeAsync(50)
		expect(released).toEqual([music.morning])
		expect(opened).toEqual([music.morning])
		const restart = await stage.play(params)
		await vi.advanceTimersByTimeAsync(50)
		const load = Promise.withResolvers<void>()
		const animation = Promise.withResolvers<void>()
		vi.spyOn(AssetWindow.prototype, 'sync').mockReturnValueOnce(load.promise)
		vi.spyOn(PixiStage.prototype, 'commit').mockReturnValueOnce(
			animation.promise,
		)
		const restoring = restart.restore(saved)
		await vi.advanceTimersByTimeAsync(1000)
		expect(released).toEqual([music.morning, music.night])
		expect(opened).toEqual(released)
		load.resolve()
		await vi.advanceTimersByTimeAsync(50)
		expect(opened).toEqual([music.morning, music.night, music.morning])
		animation.resolve()
		await restoring
		vi.spyOn(AssetWindow.prototype, 'sync').mockRejectedValueOnce(
			new Error('restore failed'),
		)
		await expect(restart.restore(saved)).rejects.toThrow('restore failed')
		await vi.advanceTimersByTimeAsync(1000)
		expect(released).toEqual(opened)
		await stage.play({ ...params, restore: saved })
		await vi.advanceTimersByTimeAsync(50)
		expect(opened).toEqual([
			music.morning,
			music.night,
			music.morning,
			music.morning,
		])
		const abort = new AbortController()
		await stage.play({ ...params, signal: abort.signal })
		abort.abort()
		await vi.advanceTimersByTimeAsync(1000)
		expect(opened).toHaveLength(4)
		expect(released).toEqual(opened)
	} finally {
		await stage.destroy()
		vi.useRealTimers()
	}
})
it('reports empty playback, missing start positions and stage loading errors without publishing snapshots', async () => {
	const abort = new AbortController()
	const rendered = vi.fn()
	const snapshots = vi.fn()
	await mount(new Element() as unknown as HTMLElement, [], abort.signal, {
		onBeat: rendered,
		onSnapshot: snapshots,
	})
	expect(rendered).toHaveBeenCalledWith(undefined)
	await expect(
		mount(new Element() as unknown as HTMLElement, fixture(), abort.signal, {
			onBeat: rendered,
			start: { ...position, sentenceId: 'removed' },
		}),
	).rejects.toThrow('存档中的句子已不存在')
	vi.spyOn(AssetWindow.prototype, 'sync').mockRejectedValueOnce(
		new Error('missing asset'),
	)
	const error = vi.fn()
	await mount(
		new Element() as unknown as HTMLElement,
		fixture(),
		abort.signal,
		{
			onError: error,
			onSnapshot: snapshots,
		},
	)
	expect(error).toHaveBeenCalledWith(new Error('missing asset'))
	expect(snapshots).not.toHaveBeenCalled()
	abort.abort()
})

it('restarts restored text using the destination sentence advancement mode', async () => {
	const scenes = fixture()
	scenes[0].beats[1].advance = { kind: 'auto' }
	const abort = new AbortController()
	const player = await mount(
		new Element() as unknown as HTMLElement,
		scenes,
		abort.signal,
		{
			chapterId: 'chapter',
		},
	)
	const first = player?.snapshot
	if (!first || !player) throw new Error('Missing fixture snapshot')
	await player.restore({ ...first, position })
	expect(mountText).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining({ auto: true, continueImmediately: true }),
	)
	await player.restore(first)
	expect(mountText).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining({ auto: false, continueImmediately: false }),
	)
	abort.abort()
})

it('reveals only the first sample line, after a leading wait, without advancing it', async () => {
	const compiled = compileScript(
		'scene 夜\nsource p0001\n@wait #0001\n: First #0002\n: Second #0003',
		{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
	const host = new Element()
	host.style.getPropertyValue = () => '90'
	const abort = new AbortController()
	try {
		const player = await mount(
			host as unknown as HTMLElement,
			compiled.scenes,
			abort.signal,
			{ instantFirstLine: true },
		)
		expect(mountText).not.toHaveBeenCalled()
		host.dispatchEvent(new Event('click'))
		await vi.waitFor(() =>
			expect(player.snapshot?.position.sentenceId).toBe('0002'),
		)
		expect(vi.mocked(mountText).mock.lastCall?.[2]).toMatchObject({
			millisecondsPerCharacter: 0,
			skip: false,
		})
		host.dispatchEvent(new Event('click'))
		await vi.waitFor(() =>
			expect(player.snapshot?.position.sentenceId).toBe('0003'),
		)
		expect(
			vi.mocked(mountText).mock.lastCall?.[2]?.millisecondsPerCharacter,
		).toBe(90)
	} finally {
		abort.abort()
	}
})

it.each(['{wait 0.4}灯亮了', '{speed 0.5}灯亮了{/speed}', '灯亮了 cont'])(
	'preserves authored first-line timing in a sample: %s',
	async (line) => {
		const compiled = compileScript(
			`scene 夜\nsource p0001\n: ${line} #0001\n: Second #0002`,
			{ ...context, paragraphIds: ['p0001'], sceneIds: [position.sceneId] },
		)
		if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))
		const host = new Element()
		host.style.getPropertyValue = () => '90'
		const abort = new AbortController()
		try {
			await mount(
				host as unknown as HTMLElement,
				compiled.scenes,
				abort.signal,
				{
					instantFirstLine: true,
				},
			)
			expect(
				vi.mocked(mountText).mock.calls[0][2]?.millisecondsPerCharacter,
			).toBe(90)
		} finally {
			abort.abort()
		}
	},
)

it('holds scripted delay until text finishes and responds to text-setting and skip events', async () => {
	vi.useFakeTimers()
	try {
		const scenes = fixture()
		scenes[0].beats[0].advance = { kind: 'delay', seconds: 1 }
		const text = Promise.withResolvers<void>()
		vi.mocked(mountText).mockReturnValueOnce({
			finished: text.promise,
			click: () => false,
			dispose: vi.fn(),
		})
		const host = new Element()
		const abort = new AbortController()
		const rendered = vi.fn()
		await mount(host as unknown as HTMLElement, scenes, abort.signal, {
			onBeat: rendered,
		})
		await vi.advanceTimersByTimeAsync(2000)
		expect(rendered).toHaveBeenCalledTimes(1)
		host.dispatchEvent(new Event('novelive:player-skip'))
		expect(mountText).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ skip: true }),
		)
		text.resolve()
		await vi.advanceTimersByTimeAsync(999)
		expect(rendered).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(rendered).toHaveBeenLastCalledWith(scenes[0].beats[1])
		host.style.getPropertyValue = () => '10'
		host.dispatchEvent(new Event('novelive:player-settings'))
		expect(mountText).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({ millisecondsPerCharacter: 10 }),
		)
		abort.abort()
	} finally {
		vi.useRealTimers()
	}
})

it('starts a second playback on the same stage with no sprites or text left from the first', async () => {
	const host = new Element() as unknown as HTMLElement
	const abort = new AbortController()
	const stage = await mountPlayerStage(host, resources)
	abort.signal.addEventListener('abort', () => void stage.destroy(), {
		once: true,
	})
	const first = await stage.play({
		scenes: fixture(),
		onError: vi.fn(),
		onAssetFailure: vi.fn(),
		chapterId: 'chapter',
	})
	expect(first.state.background?.assetId).toBe('room/dusk')
	expect(first.state.sprites.center?.assetId).toBe('traveler/coat/calm')
	const firstTextMounts = vi.mocked(mountText).mock.calls.length
	expect(firstTextMounts).toBeGreaterThan(0)
	const reset = vi.spyOn(PixiStage.prototype, 'reset')
	const invalidate = vi.spyOn(AssetWindow.prototype, 'invalidate')
	const commits = vi.spyOn(PixiStage.prototype, 'commit')
	// 第二轮播放必须先复位舞台（无残留立绘／背景／台词），再从空状态重建。
	const empty = compileScript('scene 夜\nsource p0001\n: Only text #0001', {
		...context,
		paragraphIds: ['p0001'],
		sceneIds: ['aaaabbbb'],
	})
	if (!empty.ok) throw new Error(JSON.stringify(empty.diagnostics))
	const second = await stage.play({
		scenes: empty.scenes,
		onError: vi.fn(),
		onAssetFailure: vi.fn(),
		chapterId: 'chapter',
	})
	expect(reset).toHaveBeenCalledOnce()
	expect(invalidate).toHaveBeenCalledOnce()
	expect(second.state.background).toBeNull()
	expect(second.state.sprites).toEqual({})
	// 新播放的首帧提交不含任何动作动画：与全新挂载的首拍一致。
	const firstCommit = commits.mock.calls.at(-1)
	expect(firstCommit?.[2]).toEqual(
		empty.scenes[0].beats[0].actions.length
			? empty.scenes[0].beats[0].actions
			: [],
	)
	// 第一轮播放在第二轮开始后不再产生新的文本挂载之外的快照。
	expect(second.snapshot?.stage.text?.content).toEqual(
		expect.arrayContaining([expect.objectContaining({ text: 'Only text' })]),
	)
	first.stop()
	abort.abort()
})
