import type { BrowserWindow } from 'electron'
import { beforeEach, expect, test, vi } from 'vitest'
import { installProgressIpc } from '../../apps/desktop/src/progress-ipc'
import { PackageWrites } from '../../apps/desktop/src/save-data/package-writes'
import { installedProgressKey } from '../../packages/creator/src/contract'
import type { WorkProgress } from '../../packages/player/src/contract'

const store = vi.hoisted(() => ({
	handle: vi.fn(),
	load: vi.fn(),
	save: vi.fn(),
	saveSlot: vi.fn(),
	thumbnail: vi.fn(),
}))
vi.mock('electron', () => ({ ipcMain: { handle: store.handle } }))
vi.mock('../../apps/desktop/src/save-data', () => ({
	createDesktopProgressStore: async () => store,
}))

const position = { chapterId: 'ch1', sceneId: 'scene', sentenceId: 'sentence' }
const progress: WorkProgress = {
	mainline: position,
	read: [position],
	saves: [
		{
			slot: { kind: 'manual', slot: 1 },
			savedAt: '2026-11-23T00:00:00.000Z',
			thumbnailRef: `${'0'.repeat(64)}.webp`,
			snapshot: {
				position,
				active: [],
				stage: {
					background: null,
					sprites: {},
					cg: null,
					foreground: null,
					camera: {
						motion: 'reset',
						zoom: { scale: 1, target: 'stage' },
						shake: null,
					},
					particle: null,
					mask: null,
					filter: null,
					text: {
						kind: 'narration',
						content: [{ type: 'text', text: '开始' }],
					},
				},
			},
		},
	],
}
beforeEach(() => {
	vi.resetAllMocks()
	store.load.mockResolvedValue(progress)
	store.thumbnail.mockResolvedValue(Buffer.from('image'))
	store.saveSlot.mockResolvedValue(progress.saves[0])
})
async function setup(
	installed?: Parameters<typeof installProgressIpc>[1],
	capturePage = async () => ({ toPNG: () => Buffer.from('capture') }),
) {
	const webContents = {
		mainFrame: {},
		capturePage,
	}
	await installProgressIpc(
		() =>
			({
				webContents,
				getContentSize: () => [960, 540],
			}) as unknown as BrowserWindow,
		installed,
	)
	const handle = store.handle.mock.calls[0][1]
	const event = { sender: webContents, senderFrame: webContents.mainFrame }
	return { invoke: (input: unknown) => handle(event, input), handle, event }
}

test('成片检查只截当前主窗口选中的区域，不读写存档，拒绝子帧和越界取景', async () => {
	const capture = vi.fn(async () => ({
		toPNG: () => Buffer.from('image'),
		isEmpty: () => false,
		toDataURL: () => 'data:image/png;base64,aW1hZ2U=',
	}))
	const { invoke, event, handle } = await setup(undefined, capture)
	const rect = { x: 200, y: 30, width: 760, height: 510 }
	const request = { operation: 'captureStage', rect }
	await expect(handle({ ...event, senderFrame: {} }, request)).rejects.toThrow(
		'无效的播放器存档请求',
	)
	for (const patch of [{ x: -1 }, { height: 0 }, { width: 761 }, { y: 30.5 }])
		await expect(
			invoke({ ...request, rect: { ...rect, ...patch } }),
		).rejects.toThrow('无效')
	await expect(invoke(request)).resolves.toBe('data:image/png;base64,aW1hZ2U=')
	expect(capture).toHaveBeenCalledExactlyOnceWith(rect)
	expect(store.load).not.toHaveBeenCalled()
	expect(store.save).not.toHaveBeenCalled()
	expect(store.saveSlot).not.toHaveBeenCalled()
})

test('stops old installed sessions and drains a capture before migration', async () => {
	const id = '12345678-1234-1234-1234-123456789abc'
	const writes = new PackageWrites()
	const capture = Promise.withResolvers<{ toPNG(): Buffer<ArrayBuffer> }>()
	let version = 1
	const { invoke } = await setup(
		{ writes, hasVersion: (workId, v) => workId === id && v === version },
		() => capture.promise,
	)
	const workId = installedProgressKey(id, 1)
	const saving = invoke({
		operation: 'saveSlot',
		workId,
		slot: progress.saves[0].slot,
		snapshot: progress.saves[0].snapshot,
		rect: { x: 0, y: 0, width: 480, height: 270 },
	})
	const migrate = vi.fn()
	const updating = writes.stopAndDrain([id]).then(() => {
		migrate()
		version = 2
		writes.resume([id])
	})
	const request = { operation: 'save', workId, progress }
	await expect(invoke(request)).rejects.toThrow('作品正在更新')
	expect(migrate).not.toHaveBeenCalled()
	capture.resolve({ toPNG: () => Buffer.from('capture') })
	await saving
	await updating
	expect(store.saveSlot).toHaveBeenCalledWith(
		`package:${id}`,
		expect.anything(),
		expect.anything(),
		expect.anything(),
	)
	expect(store.saveSlot.mock.invocationCallOrder[0]).toBeLessThan(
		migrate.mock.invocationCallOrder[0],
	)
	await expect(invoke(request)).rejects.toThrow('作品版本已更新')
	await invoke({ ...request, workId: installedProgressKey(id, 2) })
	expect(store.save).toHaveBeenCalledExactlyOnceWith(`package:${id}`, progress)
})
test('thumbnail grids share validated progress and refresh after slot writes', async () => {
	const { invoke } = await setup()
	const thumbnail = {
		operation: 'thumbnail',
		workId: 'work',
		slot: { kind: 'manual', slot: 1 },
	}
	const images = await Promise.all(
		Array.from({ length: 60 }, () => invoke(thumbnail)),
	)
	expect(images).toEqual(Array(60).fill('data:image/webp;base64,aW1hZ2U='))
	expect(store.load).toHaveBeenCalledTimes(1)
	await invoke({
		operation: 'save',
		workId: 'work',
		progress: { ...progress, saves: [] },
	})
	await expect(invoke(thumbnail)).rejects.toThrow('存档为空')
	expect(store.load).toHaveBeenCalledTimes(1)
	await invoke({
		operation: 'saveSlot',
		workId: 'work',
		slot: progress.saves[0].slot,
		snapshot: progress.saves[0].snapshot,
		rect: { x: 0, y: 0, width: 480, height: 270 },
	})
	await invoke(thumbnail)
	expect(store.load).toHaveBeenCalledTimes(2)
})
test('invalid senders and corrupt progress cannot populate the thumbnail cache', async () => {
	const { invoke, handle, event } = await setup()
	const request = { operation: 'load', workId: 'work' }
	await expect(handle({ ...event, sender: {} }, request)).rejects.toThrow(
		'无效的播放器存档请求',
	)
	expect(store.load).not.toHaveBeenCalled()
	store.load.mockResolvedValueOnce({ mainline: 123 })
	await expect(invoke(request)).rejects.toThrow('存档文件格式无效')
	await expect(invoke(request)).resolves.toEqual(progress)
	expect(store.load).toHaveBeenCalledTimes(2)
})

test("explicit loads refresh another instance's progress without disabling thumbnail caching", async () => {
	const { invoke } = await setup()
	const request = { operation: 'load', workId: 'work' }
	await expect(invoke(request)).resolves.toEqual(progress)
	const newer = {
		...progress,
		mainline: { ...position, sentenceId: 'newer' },
		saves: [
			...progress.saves,
			{ ...progress.saves[0], slot: { kind: 'quick' } },
		],
	}
	store.load.mockResolvedValue(newer)
	await expect(invoke(request)).resolves.toEqual(newer)
	await invoke({
		operation: 'thumbnail',
		workId: 'work',
		slot: { kind: 'quick' },
	})
	expect(store.load).toHaveBeenCalledTimes(2)
})
