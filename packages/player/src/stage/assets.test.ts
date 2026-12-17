import { Assets } from 'pixi.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlaybackBeat } from '../contract/playback'
import { AssetWindow, lookahead } from './assets'

afterEach(() => vi.restoreAllMocks())

describe('asset reference window', () => {
	it('does not block a ready stage on unresolved lookahead decoding', async () => {
		const { promise: future, resolve } = Promise.withResolvers<unknown>()
		vi.spyOn(Assets, 'load').mockImplementation(
			(request: unknown) =>
				((request as { src: string }).src === 'future'
					? future
					: Promise.resolve({ destroyed: true })) as never,
		)
		vi.spyOn(Assets, 'unload').mockResolvedValue(undefined)
		const window = new AssetWindow({ resolveAsset: (id) => id }, () => {})
		await window.sync(['current'], ['future'])
		expect(window.get('current')).toBeDefined()
		resolve({ destroyed: true })
		await window.destroy()
	})
	it('handles an empty window and degrades missing assets to placeholder with a single report', async () => {
		const failure = new Error('missing')
		const reported = vi.fn()
		const window = new AssetWindow(
			{
				resolveAsset: () => {
					throw failure
				},
			},
			reported,
		)
		await window.sync([], [])
		expect(() => window.get('missing')).toThrow('素材未预载')
		await window.sync(['missing'], [])
		// 占位降级不阻断舞台：sync 正常完成，get 返回占位纹理，原因只上报一次。
		expect(window.get('missing')).toBeDefined()
		expect(reported).toHaveBeenCalledExactlyOnceWith(failure, 'missing')
		await window.sync(['missing'], [])
		expect(reported).toHaveBeenCalledExactlyOnceWith(failure, 'missing')
		await window.destroy()
	})
	it('retains stage and lookahead references across aliases and player instances', async () => {
		const destroy = vi.fn()
		const texture = { destroyed: false, destroy }
		vi.spyOn(Assets, 'load').mockResolvedValue(texture)
		const unload = vi.spyOn(Assets, 'unload').mockResolvedValue(undefined)
		const resources = { resolveAsset: () => 'shared.png' }
		const first = new AssetWindow(resources, () => {})
		const second = new AssetWindow(resources, () => {})
		await first.sync(['hero'], ['hero', 'alias'])
		await second.sync(['hero'], [])
		await first.sync([], ['alias'])
		expect(unload).not.toHaveBeenCalled()
		await first.destroy()
		expect(unload).not.toHaveBeenCalled()
		await second.destroy()
		expect(unload).toHaveBeenCalledExactlyOnceWith('shared.png')
		expect(destroy).toHaveBeenCalledExactlyOnceWith(true)
	})
	it('degrades a failed load to placeholder, retries it on the next sync and disposes in-flight loads after teardown', async () => {
		const failure = new Error('decode failed')
		const load = vi.spyOn(Assets, 'load').mockRejectedValueOnce(failure)
		const unload = vi.spyOn(Assets, 'unload').mockResolvedValue(undefined)
		const texture = { destroyed: false, destroy: vi.fn() }
		const reported = vi.fn()
		const window = new AssetWindow(
			{ resolveAsset: () => 'retry.png' },
			reported,
		)
		await window.sync(['hero'], [])
		expect(reported).toHaveBeenCalledExactlyOnceWith(failure, 'hero')
		load.mockResolvedValueOnce(texture)
		// 占位条目不缓存失败：下一次 sync 重新加载，成功后照常入缓存。
		await window.sync(['hero'], [])
		expect(window.get('hero')).toBe(texture)
		await window.destroy()
		expect(unload).toHaveBeenCalledOnce()
	})
	it('revalidates cached resource URLs after invalidate and reloads only changed ones', async () => {
		const load = vi.spyOn(Assets, 'load').mockImplementation(
			(request: unknown) =>
				Promise.resolve({
					destroyed: false,
					destroy: vi.fn(),
					src: (request as { src: string }).src,
				}) as never,
		)
		vi.spyOn(Assets, 'unload').mockResolvedValue(undefined)
		// 内容哈希变化的素材资源地址随之变化（player/<hash><ext>），
		// 编辑器落盘后的下一轮播放必须加载新纹理；未变化的沿用缓存。
		let heroUrl = 'hero-v1.png'
		const window = new AssetWindow(
			{ resolveAsset: (id) => (id === 'hero' ? heroUrl : `${id}.png`) },
			() => {},
		)
		await window.sync(['hero', 'room'], [])
		const before = window.get('hero')
		load.mockClear()
		window.invalidate()
		await window.sync(['hero', 'room'], [])
		expect(load).not.toHaveBeenCalled()
		expect(window.get('hero')).toBe(before)
		heroUrl = 'hero-v2.png'
		window.invalidate()
		await window.sync(['hero', 'room'], [])
		expect(load).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ src: 'hero-v2.png' }),
		)
		expect(window.get('hero')).not.toBe(before)
		await window.destroy()
	})
	it('counts sentences rather than stage-only beats and clamps the 20–32 sentence budget', () => {
		const beats: PlaybackBeat[] = Array.from({ length: 40 }, (_, i) => ({
			sceneId: 'scene',
			actions: [
				{
					type: 'action',
					line: 1,
					col: 1,
					name: 'bg',
					args: {},
					assets: [{ id: String(i) }],
				},
			],
			cue: {
				kind: 'text',
				position: { chapterId: 'ch', sceneId: 'scene', sentenceId: String(i) },
				text: { kind: 'narration', content: [] },
			},
			advance: { kind: 'click' },
		}))
		expect(lookahead(beats, 0)).toHaveLength(32)
		expect(lookahead(beats, 0, 1)).toHaveLength(20)
		expect(lookahead(beats, 0, 100)).toHaveLength(32)
		expect(lookahead(beats, 40)).toEqual([])
	})
})
