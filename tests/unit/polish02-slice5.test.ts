import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { FileProgressStore } from '../../apps/desktop/src/save-data'
import { playerProgressRequest } from '../../packages/creator/src/contract/player-progress'
import { extractPackageContained } from '../../packages/creator/src/share/extract'
import { openPackage } from '../../packages/format/src/package/codec'
import { exportPackage } from '../../packages/format/src/package/codec/export'
import type {
	SaveEntry,
	WorkProgress,
} from '../../packages/player/src/contract'
import { stageCaptureRect } from '../../packages/ui/src/pages/player/stage-capture'
import { scope, writeProject } from '../fixtures/work-packages/series'

const directories: string[] = []
afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	)
})
async function makeTempdir() {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-slice5-'))
	directories.push(directory)
	return directory
}

const position = { chapterId: 'ch1', sceneId: 'scene', sentenceId: 'sentence' }
const snapshot = {
	position,
	active: [],
	stage: {
		background: null,
		sprites: {},
		cg: null,
		foreground: null,
		camera: {
			motion: 'reset' as const,
			zoom: { scale: 1, target: 'stage' as const },
			shake: null,
		},
		particle: null,
		mask: null,
		filter: null,
		text: {
			kind: 'narration' as const,
			content: [{ type: 'text' as const, text: '开始' }],
		},
	},
}
function entry(slot: SaveEntry['slot'], thumbnailRef: string): SaveEntry {
	return { slot, savedAt: '2026-12-04T00:00:00.000Z', thumbnailRef, snapshot }
}

test('PLY-3: deleting a save slot removes the entry and its orphan thumbnail', async () => {
	const root = await makeTempdir()
	const store = new FileProgressStore(root)
	const workId = 'work-delete'
	const manual = entry({ kind: 'manual', slot: 1 }, `${'a'.repeat(64)}.webp`)
	const quick = entry({ kind: 'quick' }, `${'b'.repeat(64)}.webp`)
	const progress: WorkProgress = {
		mainline: null,
		read: [],
		saves: [manual, quick],
	}
	await store.save(workId, progress)
	// Both thumbnails exist on disk (written as the save flow would).
	const directory = join(
		root,
		'player-progress',
		(await import('node:crypto'))
			.createHash('sha256')
			.update(workId)
			.digest('hex'),
	)
	await writeFile(join(directory, manual.thumbnailRef), 'manual-image')
	await writeFile(join(directory, quick.thumbnailRef), 'quick-image')

	// Deleting the quick slot (same treatment as manual slots — PLY-3) drops
	// exactly that entry and collects the now-unreferenced thumbnail file.
	await store.deleteSlot(workId, { kind: 'quick' })
	const after = await store.load(workId)
	expect(after?.saves.map((save) => save.slot)).toEqual([manual.slot])
	expect(
		(await readdir(directory)).filter((file) => file.endsWith('.webp')),
	).toEqual([manual.thumbnailRef])

	// Deleting the last slot removes the final thumbnail too.
	await store.deleteSlot(workId, manual.slot)
	expect((await store.load(workId))?.saves).toEqual([])
	expect(
		(await readdir(directory)).filter((file) => file.endsWith('.webp')),
	).toEqual([])
})

test('PLY-3: renaming a save slot sets, trims and clears the label in place', async () => {
	const root = await makeTempdir()
	const store = new FileProgressStore(root)
	const workId = 'work-rename'
	const manual = entry({ kind: 'manual', slot: 3 }, `${'c'.repeat(64)}.webp`)
	await store.save(workId, { mainline: null, read: [], saves: [manual] })

	await store.renameSlot(workId, manual.slot, '  结局之前  ')
	expect((await store.load(workId))?.saves[0].label).toBe('结局之前')
	// Empty input clears the label instead of storing whitespace.
	await store.renameSlot(workId, manual.slot, '   ')
	expect((await store.load(workId))?.saves[0].label).toBeUndefined()
	// Overlong labels are truncated to the contract limit.
	await store.renameSlot(workId, manual.slot, '长'.repeat(80))
	expect((await store.load(workId))?.saves[0].label).toHaveLength(60)
})

test('PLY-3: progress contract admits deleteSlot and renameSlot operations', () => {
	expect(
		playerProgressRequest.check({
			operation: 'deleteSlot',
			workId: 'w',
			slot: { kind: 'quick' },
		}),
	).toBe(true)
	expect(
		playerProgressRequest.check({
			operation: 'renameSlot',
			workId: 'w',
			slot: { kind: 'manual', slot: 2 },
			label: '分支前',
		}),
	).toBe(true)
	expect(
		playerProgressRequest.check({
			operation: 'renameSlot',
			workId: 'w',
			slot: { kind: 'manual', slot: 2 },
			label: 'x'.repeat(61),
		}),
	).toBe(false)
})

test('SHR-1: cancelling an export reports cancelled and leaves no partial package', async () => {
	const root = await makeTempdir()
	const project = join(root, 'project')
	await writeProject(project)
	const destination = join(root, 'out.novelive')
	const controller = new AbortController()
	const progress: [number, number][] = []
	const exporting = exportPackage({
		projectRoot: project,
		destination,
		scope,
		signal: controller.signal,
		onProgress: (done, total) => progress.push([done, total]),
	})
	controller.abort()
	await expect(exporting).rejects.toMatchObject({ code: 'cancelled' })
	// No partial package at the destination; the staging directory is cleaned.
	await expect(readdir(root)).resolves.not.toContain('out.novelive')
	expect(
		(await readdir(root)).filter((name) =>
			name.startsWith('.novelive-export-'),
		),
	).toEqual([])

	// A completed export reports real entry counts ending at total.
	const done: [number, number][] = []
	const works = await exportPackage({
		projectRoot: project,
		destination,
		scope,
		onProgress: (progressDone, total) => done.push([progressDone, total]),
	})
	expect(works.length).toBeGreaterThan(0)
	expect(done.length).toBeGreaterThan(1)
	const [lastDone, lastTotal] = done[done.length - 1]
	expect(lastDone).toBe(lastTotal)
	// Totals are stable across callbacks (real enumeration, not a guess).
	expect(new Set(done.map(([, total]) => total)).size).toBe(1)
})

// 真实作品包：用 exportPackage 从夹具工程导出，保证层级校验通过，
// 也让导入测试覆盖真实的导出→导入往返。
async function writeArchive(root: string, destination: string) {
	const project = join(root, 'archive-project')
	await writeProject(project)
	await exportPackage({ projectRoot: project, destination, scope })
}

test('SHR-2: cancelling extraction reports cancelled and removes the half-written tree', async () => {
	const root = await makeTempdir()
	const archivePath = join(root, 'in.novelive')
	await writeArchive(root, archivePath)
	using archive = await openPackage(archivePath)
	const destination = join(root, 'extracted')
	const controller = new AbortController()
	controller.abort()
	await expect(
		extractPackageContained(archive, destination, {
			signal: controller.signal,
		}),
	).rejects.toMatchObject({ code: 'cancelled' })
	await expect(readdir(root)).resolves.not.toContain('extracted')
})

test('SHR-2: extraction progress reports real entry counts', async () => {
	const root = await makeTempdir()
	const archivePath = join(root, 'in.novelive')
	await writeArchive(root, archivePath)
	using archive = await openPackage(archivePath)
	const destination = join(root, 'extracted')
	const seen: [number, number][] = []
	await extractPackageContained(archive, destination, {
		onProgress: (done, total) => seen.push([done, total]),
	})
	expect(seen.length).toBeGreaterThan(0)
	const [lastDone, lastTotal] = seen[seen.length - 1]
	expect(lastDone).toBe(lastTotal)
	expect(lastTotal).toBeGreaterThanOrEqual(2)
})

test('SHR-1/SHR-2: share contract admits operationId, cancel and progress shapes', async () => {
	const { shareRequest } = await import(
		'../../packages/creator/src/contract/share'
	)
	expect(
		shareRequest.check({
			operation: 'export',
			projectRoot: '/tmp/project',
			scope: {
				level: 'work',
				volumeId: 'vol-a',
				workId: '00000000-0000-4000-8000-000000000001',
			},
			includeSource: false,
			destination: '/tmp/x.novelive',
			operationId: 'op-1',
		}),
	).toBe(true)
	expect(shareRequest.check({ operation: 'cancel', operationId: 'op-1' })).toBe(
		true,
	)
	expect(shareRequest.check({ operation: 'cancel' })).toBe(false)
})

// ---------- IPC-13 / IPC-12：事件驱动的章末等待与装载串行化（UI 行为） ----------

test('IPC-12: serialized chapter loads cancel the superseded call and drop stale results', async () => {
	const { LoadSerializer } = await import(
		'../../packages/ui/src/pages/player/load-serializer'
	)
	const serializer = new LoadSerializer()
	const cancelled: string[] = []
	const makeCall = (name: string) => ({
		cancel: () => cancelled.push(name),
	})

	// 第一次装载开始并在途；第二次装载开始时必须取消第一次的在途调用。
	const first = serializer.begin()
	const firstCall = makeCall('first')
	serializer.track(firstCall)
	const second = serializer.begin()
	expect(cancelled).toEqual(['first'])
	// 第一次装载已被超越：它的结果必须丢弃，不得落地。
	expect(serializer.isCurrent(first)).toBe(false)
	expect(serializer.isCurrent(second)).toBe(true)

	// finish 只清除仍是当前登记的调用；迟到的 finish 不清掉新装载的在途。
	const secondCall = makeCall('second')
	serializer.track(secondCall)
	serializer.finish(firstCall)
	const third = serializer.begin()
	expect(cancelled).toEqual(['first', 'second'])
	serializer.finish(secondCall)
	// 已经被第三次 begin 取消过的 second：finish 幂等，不影响第三次。
	expect(serializer.isCurrent(third)).toBe(true)
	expect(serializer.isCurrent(second)).toBe(false)
})

test('PLY-2: an unpublished deep-linked chapter and a work without playable chapters fail distinctly', async () => {
	// 后端语义（m1b-player 已覆盖抛错本身）：深链未发布章与整本书无可玩章
	// 都抛 unpublished，但深链场景错误指向具体章节 —— 界面据此区分
	// 「本章尚未发布（可改玩已发布章）」与「本作品还没有可供游玩的章节」。
	const { loadPlayerChapter } = await import(
		'../../packages/creator/src/project/player'
	)
	const { Project } = await import('../../packages/creator/src/project')
	const { projectFiles } = await import('../../packages/format/src/model')
	const { seedPlayerProject, playerRef, playerScript, playerWorkId } =
		await import('../fixtures/minimal-player')
	const directory = await makeTempdir()
	const root = join(directory, 'project')
	const cache = join(directory, 'cache')
	await seedPlayerProject(
		root,
		Buffer.from('background'),
		Buffer.from('portrait'),
	)
	{
		using project = await Project.open(root)
		const file = projectFiles.work('v1', playerWorkId)
		await project.write(file, {
			...(await project.read(file)),
			chapterIds: ['ch1', 'ch2'],
		})
		await project.write(
			projectFiles.chapter({ ...playerRef, chapterId: 'ch2' }),
			{
				...(await project.read(projectFiles.chapter(playerRef))),
				chapterId: 'ch2',
				title: '第二章',
			},
		)
		await project.writeFile(
			projectFiles.scene({ ...playerRef, chapterId: 'ch2' }, 'aaaabbbb'),
			playerScript,
		)
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(playerWorkId, '测试')
		project.database
			.prepare(
				"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, 'ch1', 1, 'waiting'), (?, 'ch2', 2, 'producing')",
			)
			.run(playerWorkId, playerWorkId)
	}
	// 深链 ch2（制作中）：unpublished，且界面能拿到章的存在性 —— 章节存在于
	// 作品章节清单中，只是未发布 → 「本章尚未发布」。
	const deepLink = await loadPlayerChapter(
		root,
		playerWorkId,
		cache,
		'ch2',
	).then(
		() => null,
		(error: unknown) => error as { code?: string },
	)
	expect(deepLink?.code).toBe('unpublished')
	// 不指定章节、整本书没有已发布章：同样 unpublished，但没有任何一章可玩
	// → 「本作品还没有可供游玩的章节」。两者的区分信息是章节是否真实存在
	// 于制作清单（界面以 chapters 列表佐证），而非错误码本身。
	const wholeWork = await loadPlayerChapter(root, playerWorkId, cache).then(
		() => null,
		(error: unknown) => error as { code?: string },
	)
	expect(wholeWork?.code).toBe('unpublished')
	// ch1 存在但 waiting、ch2 存在但 producing：深链一个完全不存在的章节
	// 是 not_found，与 unpublished 明确分开 —— 界面不会把死链说成「尚未发布」。
	const missing = await loadPlayerChapter(
		root,
		playerWorkId,
		cache,
		'nope',
	).then(
		() => null,
		(error: unknown) => error as { code?: string },
	)
	expect(missing?.code).toBe('not_found')
})

test('PLY-2: with no explicit chapter the player loads the first published chapter, not chapter one', async () => {
	// 第一章还在制作、第二章已发布是正常状态（制作顺序可被优先级调整）：
	// 不指定章节的装载必须落在已发布的 ch2 上，而不是对着 ch1 报
	// unpublished——「播放已发布章节」按钮走的正是这条无 chapterId 路径。
	const { loadPlayerChapter } = await import(
		'../../packages/creator/src/project/player'
	)
	const { Project } = await import('../../packages/creator/src/project')
	const { projectFiles } = await import('../../packages/format/src/model')
	const { seedPlayerProject, playerRef, playerScript, playerWorkId } =
		await import('../fixtures/minimal-player')
	const directory = await makeTempdir()
	const root = join(directory, 'project')
	const cache = join(directory, 'cache')
	await seedPlayerProject(
		root,
		Buffer.from('background'),
		Buffer.from('portrait'),
	)
	{
		using project = await Project.open(root)
		const file = projectFiles.work('v1', playerWorkId)
		await project.write(file, {
			...(await project.read(file)),
			chapterIds: ['ch1', 'ch2'],
		})
		await project.write(
			projectFiles.chapter({ ...playerRef, chapterId: 'ch2' }),
			{
				...(await project.read(projectFiles.chapter(playerRef))),
				chapterId: 'ch2',
				title: '第二章',
			},
		)
		await project.writeFile(
			projectFiles.scene({ ...playerRef, chapterId: 'ch2' }, 'aaaabbbb'),
			playerScript,
		)
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 0)',
			)
			.run(playerWorkId, '测试')
		// ch1 制作中、ch2 已发布：无章节参数的装载必须选 ch2。
		project.database
			.prepare(
				"INSERT INTO chapter (work_id, chapter_id, ord, user_state) VALUES (?, 'ch1', 1, 'producing'), (?, 'ch2', 2, 'published')",
			)
			.run(playerWorkId, playerWorkId)
	}
	const loaded = await loadPlayerChapter(root, playerWorkId, cache)
	expect(loaded.chapter.chapterId).toBe('ch2')
	// 两章都没有已发布时，照旧以 unpublished 诚实拒绝。
	{
		using project = await Project.open(root)
		project.database
			.prepare("UPDATE chapter SET user_state = 'producing' WHERE work_id = ?")
			.run(playerWorkId)
	}
	const rejected = await loadPlayerChapter(root, playerWorkId, cache).then(
		() => null,
		(error: unknown) => error as { code?: string },
	)
	expect(rejected?.code).toBe('unpublished')
})

test('SHR-2: import-as-project bindings are atomic and carry the work title line', async () => {
	// 绑定格式与 relocate/remember 同一约定：第一行目录、第二行作品名，
	// 书库 unreadable 行靠它显示作品名而不是裸 UUID；temp+rename 原子写
	// 不留半截绑定。
	const directory = await makeTempdir()
	const archivePath = join(directory, 'series.novelive')
	await writeArchive(directory, archivePath)
	const { importProject } = await import(
		'../../packages/creator/src/share/project'
	)
	const { parseBinding } = await import(
		'../../packages/creator/src/project/binding'
	)
	using archive = await openPackage(archivePath)
	const parent = join(directory, 'projects-parent')
	const dataDir = join(directory, 'user-data')
	await mkdir(parent, { recursive: true })
	const { projectRoot, workIds } = await importProject(archive, parent, dataDir)
	expect(workIds.length).toBeGreaterThanOrEqual(1)
	const { readFile, readdir } = await import('node:fs/promises')
	const titles = new Map(archive.works.map(({ work }) => [work.title, true]))
	for (const workId of workIds) {
		const content = await readFile(join(dataDir, 'projects', workId), 'utf8')
		const binding = parseBinding(content)
		expect(binding?.directory).toBe(projectRoot)
		expect(binding?.title).toBeTruthy()
		expect(titles.has(binding?.title ?? '')).toBe(true)
	}
	// 原子写不留临时文件：dataDir 下没有 .binding-*.tmp 残留。
	const leftovers = (await readdir(dataDir)).filter((name) =>
		name.startsWith('.binding-'),
	)
	expect(leftovers).toEqual([])
})

test('PLY-3: save-slot label truncation counts code points, never splitting a surrogate pair', async () => {
	// '🎭' 占两个 UTF-16 码元：61 个 emoji 的标签按码元 slice(0, 60)
	// 会劈开第 30 对代理——落盘的半截代理渲染成 U+FFFD。按码点截断
	// 必须保留 60 个完整 emoji。
	const root = await makeTempdir()
	const store = new FileProgressStore(root)
	const workId = 'work-emoji'
	const manual = entry({ kind: 'manual', slot: 1 }, `${'d'.repeat(64)}.webp`)
	await store.save(workId, { mainline: null, read: [], saves: [manual] })
	await store.renameSlot(workId, manual.slot, '🎭'.repeat(61))
	const label = (await store.load(workId))?.saves[0].label
	expect(label).toBe('🎭'.repeat(60))
	expect([...(label ?? '')]).toHaveLength(60)
	// 首尾 trim 按码元语义不变，混合文本同样按码点截断。
	await store.renameSlot(workId, manual.slot, `前缀${'🎭'.repeat(70)}`)
	const mixed = (await store.load(workId))?.saves[0].label
	expect([...(mixed ?? '')]).toHaveLength(60)
	expect(mixed?.startsWith('前缀🎭')).toBe(true)
	expect(mixed?.endsWith('�')).toBe(false)
})

test('IPC-12: a cancelled chapter load stops copying assets instead of running to completion', async () => {
	// 取消信号贯穿到素材拷贝：被超越的装载不再闷头把数百 MB 纹理复制完。
	// 取消的拒绝是 typed cancelled，且绝不能被素材缺失的占位降级吞掉。
	const { loadPlayerChapter } = await import(
		'../../packages/creator/src/project/player'
	)
	const { seedPlayerProject, playerWorkId } = await import(
		'../fixtures/minimal-player'
	)
	const directory = await makeTempdir()
	const root = join(directory, 'project')
	const cache = join(directory, 'cache')
	await seedPlayerProject(
		root,
		Buffer.from('background'),
		Buffer.from('portrait'),
	)
	const controller = new AbortController()
	controller.abort()
	const rejected = await loadPlayerChapter(
		root,
		playerWorkId,
		cache,
		undefined,
		controller.signal,
	).then(
		() => null,
		(error: unknown) => error as { code?: string },
	)
	expect(rejected?.code).toBe('cancelled')
	// 取消发生在拷贝开工之前：缓存目录里一个素材文件都不该出现。
	const { readdir: list } = await import('node:fs/promises')
	const copied = await list(join(cache, 'player')).catch(() => [] as string[])
	expect(copied).toEqual([])
	// 对照：未取消的装载正常落地（同一夹具、同一缓存根的另一目录）。
	const loaded = await loadPlayerChapter(
		root,
		playerWorkId,
		join(directory, 'cache-warm'),
	)
	expect(loaded.chapter.chapterId).toBe('ch1')
})

test('PLY-3: the stage capture rect never overflows the content size', () => {
	// 宿主（progress-ipc）对截图范围有硬校验：x+width / y+height 超出内容
	// 尺寸即拒。亚像素圆整方向错了就会越界——Math.ceil(x)+Math.floor(width)
	// 在 x 与 width 同为亚像素时合起来比内容宽多出一个物理像素，存档随之
	// 失败。换算必须同向 floor 并按视口收钳：舞台 inset:0 贴满视口，测量
	// 噪声再偏，x+width 也绝不越过内容尺寸。
	const viewport = { width: 960, height: 540 }
	// 布局精度 1/64 CSS 像素：inset:0 舞台所有可实现的亚像素漂移下，
	// x+width 都必须 ≤ 内容宽，且整数对齐时一像素不丢。
	const cases: { x: number; y: number; width: number; height: number }[] = [
		{ x: 0, y: 0, width: 960, height: 540 },
	]
	for (const k of [1, 7, 19, 32, 63]) {
		const x = k / 64
		cases.push({ x, y: x, width: 960 - x, height: 540 - x })
	}
	for (const bounds of cases) {
		const rect = stageCaptureRect(bounds, viewport)
		expect(Number.isInteger(rect.x)).toBe(true)
		expect(Number.isInteger(rect.width)).toBe(true)
		expect(rect.x).toBeGreaterThanOrEqual(0)
		expect(rect.y).toBeGreaterThanOrEqual(0)
		expect(rect.x + rect.width).toBeLessThanOrEqual(viewport.width)
		expect(rect.y + rect.height).toBeLessThanOrEqual(viewport.height)
		expect(rect.width).toBeGreaterThanOrEqual(1)
		expect(rect.height).toBeGreaterThanOrEqual(1)
	}
	// 恰好整数对齐时不丢尺寸：960×540 的舞台必须截出完整的 960×540。
	expect(
		stageCaptureRect({ x: 0, y: 0, width: 960, height: 540 }, viewport),
	).toEqual({ x: 0, y: 0, width: 960, height: 540 })
	// float 噪声把右边缘量出视口一 ulp 也不许越界：钳到视口为止。
	// （0.1+0.2 的经典噪声值 0.30000000000000004，刻意不用精度丢失的字面量。）
	const drift = 0.1 + 0.2
	const noisy = stageCaptureRect(
		{ x: 0.75, y: 0.75, width: 539.25 + drift, height: 539.25 + drift },
		viewport,
	)
	expect(noisy.x + noisy.width).toBeLessThanOrEqual(viewport.width)
	expect(noisy.y + noisy.height).toBeLessThanOrEqual(viewport.height)
	// 负起点（窗口边框/滚动偏移）裁剪到 0 时宽度等比收窄，右边缘不动。
	expect(
		stageCaptureRect({ x: -10, y: -20, width: 970, height: 560 }, viewport),
	).toEqual({ x: 0, y: 0, width: 960, height: 540 })
})
