import type { CommandOutput } from '@novelive/creator/contract'
import type { PlaybackParams } from '@novelive/player/stage'
import { afterEach, expect, it, vi } from 'vitest'
import '../fixtures/mini-dom'
import { context } from '../fixtures/script/context'

// React DOM checks the environment once at import time, after mini-dom sets it up.
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter } = await import('react-router-dom')
const { PlayerPage } = await import(
	'../../packages/ui/src/features/player/PlayerPage'
)
const { SampleStage } = await import(
	'../../packages/ui/src/features/create/SampleStage'
)

const frames: (string | undefined)[] = []
const mounted = vi.fn()
vi.mock('../../packages/ui/src/features/sessions', () => ({
	useSessions: () => ({}),
}))
vi.mock('@novelive/player', () => ({
	async mountPlayerStage(surface: HTMLElement) {
		mounted()
		return {
			async play(params: PlaybackParams) {
				frames.push(surface.dataset.characterLighting)
				params.onBeat?.(params.scenes[0].beats[0])
				return { stop() {}, progress: { isRead: () => false } }
			},
			async destroy() {},
		}
	},
}))

const playback: CommandOutput<'production.playerChapter'> = {
	linked: true,
	chapters: [],
	chapter: {
		formatVersion: 1,
		chapterId: 'chapter',
		title: '夜',
		paragraphIds: ['p0001'],
		sceneIds: ['12345678'],
		cg: [],
	},
	script:
		'scene 夜\nsource p0001\n@show traveler/coat/calm center\n@shadow traveler on\n: 脚步声。 #0001',
	registry: { formatVersion: 1, entries: context.assets },
	speakers: [],
	speakerNames: {},
	customMarks: {},
}

afterEach(() => {
	frames.length = 0
	mounted.mockClear()
	vi.unstubAllGlobals()
	Reflect.deleteProperty(window, 'novelive')
})

it.each([
	['player', true],
	['player', false],
	['sample', true],
	['sample', false],
] as const)(
	'mounts %s immediately but starts playback only after applying characterLighting=%s',
	async (view, characterLighting) => {
		const config = Promise.withResolvers<unknown>()
		vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
		Object.defineProperty(window, 'novelive', {
			configurable: true,
			value: {
				host: {
					installed: { list: async () => [], chapter: async () => playback },
				},
				call(command: string) {
					if (command !== 'config.get') throw new Error(command)
					return { promise: config.promise }
				},
			},
		})
		const host = document.body.appendChild(document.createElement('div'))
		const root = createRoot(host)
		const content =
			view === 'player'
				? h(
						MemoryRouter,
						{
							initialEntries: [
								{
									pathname: '/player',
									state: { player: { workId: 'work', version: 1 } },
								},
							],
						},
						h(PlayerPage),
					)
				: h(SampleStage, {
						workId: 'work',
						firstPreview: true,
						result: {
							sampleId: 'test',
							sourceIds: ['p0001'],
							adopted: false,
							usage: { inputTokens: 0, outputTokens: 0 },
							playback,
						},
						children: null,
					})
		try {
			await act(async () => {
				root.render(content)
			})
			expect(mounted).toHaveBeenCalledOnce()
			expect(frames).toEqual([])
			await act(async () => {
				config.resolve({ playerDefaults: { characterLighting } })
			})
			expect(frames).toEqual([String(characterLighting)])
		} finally {
			await act(async () => root.unmount())
			host.remove()
		}
	},
)
