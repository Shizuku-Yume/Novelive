import { compileScript } from '@novelive/format/script'
import { Assets, type Container, type Sprite, Texture } from 'pixi.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mountPlayerStage } from '../../packages/player/src/stage/index'
import { PixiStage } from '../../packages/player/src/stage/renderer'
import { mountText } from '../../packages/player/src/text'
import { isWorkFinale } from '../../packages/ui/src/features/player/controls/position'
import { context } from '../fixtures/script/context'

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
	dataset: Record<string, string> = {}
	style: Record<string, unknown> = { getPropertyValue: () => '' }
	children: Element[] = []
	isConnected = true
	append(...nodes: Element[]) {
		this.children.push(...nodes)
	}
	replaceChildren(...nodes: Element[]) {
		this.children = [...nodes]
	}
	remove() {
		this.isConnected = false
	}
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

it('only closes a complete catalog at the end of normal reading', () => {
	const first = { chapterId: 'first', published: true }
	const last = { chapterId: 'last', published: true }
	const hole = { chapterId: 'missing', published: false }
	const current = { chapterId: 'last', mode: 'main' as const, draft: false }
	const full = [first, last]
	expect(isWorkFinale([last], current, false)).toBe(true)
	expect(isWorkFinale(full, current, false)).toBe(true)
	expect(isWorkFinale([first, hole, last], current, false)).toBe(false)
	expect(isWorkFinale([hole, last], current, false)).toBe(false)
	expect(isWorkFinale([last, hole], current, false)).toBe(false)
	expect(isWorkFinale(full, { ...current, chapterId: 'first' }, false)).toBe(
		false,
	)
	expect(isWorkFinale(full, { ...current, mode: 'reread' }, false)).toBe(false)
	expect(isWorkFinale(full, current, true)).toBe(false)
	expect(isWorkFinale(full, { ...current, draft: true }, true)).toBe(false)
})

it('reloads changed asset textures in place via reloadAssets without resetting sentenceId or text', async () => {
	const textures: Record<string, Texture> = {
		'bg.png?v=1': new Texture(),
		'bg.png?v=2': new Texture(),
		'hero.png?v=1': new Texture(),
	}
	const load = vi
		.spyOn(Assets, 'load')
		.mockImplementation(async (request: unknown) => {
			const src = (request as { src: string }).src
			const texture = textures[src]
			if (!texture) throw new Error(`Missing test texture: ${src}`)
			return texture as never
		})
	const unload = vi.spyOn(Assets, 'unload').mockResolvedValue(undefined)
	const stageRefs: PixiStage[] = []
	vi.spyOn(PixiStage.prototype, 'mount').mockImplementation(async function (
		this: PixiStage,
	) {
		const internals = this as unknown as {
			world: Container
			pictures: Container
			app: { canvas: unknown }
		}
		internals.world.addChild(internals.pictures)
		internals.app = { canvas: new Element() } as never
		stageRefs.push(this)
	})
	vi.spyOn(PixiStage.prototype, 'destroy').mockImplementation(() => {})

	const compiled = compileScript(
		'scene 夜\nsource p0001\n@bg room/dusk transition none\n@show traveler/coat/calm center\n: First #0001\n: Second #0002',
		{ ...context, paragraphIds: ['p0001'], sceneIds: ['aaaabbbb'] },
	)
	if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics))

	let bgRevision = 1
	const host = new Element() as unknown as HTMLElement
	const stage = await mountPlayerStage(host, {
		resolveAsset: (id) =>
			id === 'room/dusk' ? `bg.png?v=${bgRevision}` : 'hero.png?v=1',
	})
	const playback = await stage.play({
		scenes: compiled.scenes,
		chapterId: 'ch1',
		onError: vi.fn(),
		onAssetFailure: vi.fn(),
	})

	host.dispatchEvent(new Event('click'))
	await vi.waitFor(() =>
		expect(playback.snapshot?.position.sentenceId).toBe('0002'),
	)
	const pixiInternals = stageRefs[0] as unknown as { pictures: Container }
	const beforeBg = pixiInternals.pictures.children[0] as Sprite
	const beforeHero = (pixiInternals.pictures.children[1] as Container)
		.children[0] as Sprite
	expect(beforeBg.texture).toBe(textures['bg.png?v=1'])
	expect(beforeHero.texture).toBe(textures['hero.png?v=1'])
	const snapshotTextBefore = structuredClone(playback.snapshot?.stage.text)
	const stateTextBefore = structuredClone(playback.state.text)
	const mountCallsBefore = vi.mocked(mountText).mock.calls.length

	load.mockClear()
	bgRevision = 2
	await stage.reloadAssets(['room/dusk'])

	expect(load).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ src: 'bg.png?v=2' }),
	)
	expect(unload).toHaveBeenCalledWith('bg.png?v=1')
	const afterBg = pixiInternals.pictures.children[0] as Sprite
	const afterHero = (pixiInternals.pictures.children[1] as Container)
		.children[0] as Sprite
	expect(afterBg.texture).toBe(textures['bg.png?v=2'])
	expect(afterHero.texture).toBe(textures['hero.png?v=1'])
	expect(playback.snapshot?.position.sentenceId).toBe('0002')
	expect(playback.snapshot?.stage.text).toEqual(snapshotTextBefore)
	expect(playback.state.text).toEqual(stateTextBefore)
	expect(vi.mocked(mountText).mock.calls.length).toBe(mountCallsBefore)

	await stage.destroy()
})
