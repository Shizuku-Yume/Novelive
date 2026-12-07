import {
	cp,
	mkdir,
	mkdtemp,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import {
	listLibrary,
	relocateLibraryBinding,
	removeLibraryBinding,
} from '../../packages/creator/src/project/library'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { playerWorkId, seedPlayerProject } from '../fixtures/minimal-player'
import { createTestCipher } from '../fixtures/test-cipher'

const directories: string[] = []

afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	)
})

async function seedLibrary() {
	// 全部在 /tmp 下进行：绑定目录与工程目录都是一次性的，
	// 绝不触碰真实的应用数据与文档目录。
	const directory = await mkdtemp(join(tmpdir(), 'novelive-library-test-'))
	directories.push(directory)
	const root = join(directory, 'project')
	await seedPlayerProject(
		root,
		Buffer.from('background'),
		Buffer.from('portrait'),
	)
	await mkdir(join(directory, 'projects'))
	await writeFile(join(directory, 'projects', playerWorkId), root)
	return { directory, root }
}

test('library remove forgets the binding and keeps the project files', async () => {
	const { directory, root } = await seedLibrary()
	const before = await listLibrary(directory)
	expect(before.works).toHaveLength(1)
	expect(before.unreadable).toEqual([])

	const removed = await removeLibraryBinding(directory, playerWorkId)
	expect(removed.directory).toBe(root)

	const after = await listLibrary(directory)
	expect(after.works).toEqual([])
	expect(after.unreadable).toEqual([])
	// 工程文件原样保留：重新写回绑定后作品完整回到书库（round trip）。
	await writeFile(join(directory, 'projects', playerWorkId), root)
	const restored = await listLibrary(directory)
	expect(restored.works).toHaveLength(1)
	expect(restored.works[0]).toMatchObject({
		workId: playerWorkId,
		title: '黄昏',
		chapters: 1,
	})
	expect(restored.unreadable).toEqual([])

	await expect(
		removeLibraryBinding(directory, playerWorkId),
	).resolves.toBeTruthy()
	await expect(
		removeLibraryBinding(directory, playerWorkId),
	).rejects.toMatchObject({
		code: 'not_found',
	})
})

test('library relocate validates the target and rewrites the binding', async () => {
	const { directory, root } = await seedLibrary()
	const moved = join(directory, 'moved-project')
	await rename(root, moved)

	// 移动后原绑定失效：列表逐条报告 missing-directory。
	const broken = await listLibrary(directory)
	expect(broken.works).toEqual([])
	expect(broken.unreadable).toEqual([
		expect.objectContaining({
			workId: playerWorkId,
			directory: root,
			reason: 'missing-directory',
		}),
	])

	// 不是工程的文件夹被拒绝，绑定保持原样。
	const notProject = join(directory, 'random-folder')
	await mkdir(notProject)
	await expect(
		relocateLibraryBinding(directory, playerWorkId, notProject),
	).rejects.toMatchObject({ code: 'not-a-project' })
	expect(broken.unreadable[0].directory).toBe(root)

	// 不含这部作品的工程同样被拒绝。
	const other = join(directory, 'other-project')
	await cp(moved, other, { recursive: true })
	const foreignId = 'ffffffff-ffff-ffff-ffff-ffffffffffff'
	await writeFile(join(directory, 'projects', foreignId), other)
	await expect(
		relocateLibraryBinding(directory, foreignId, moved),
	).rejects.toMatchObject({ code: 'work-not-found' })

	// 正确的工程：绑定重写，作品可读，round trip 完成。
	const relocated = await relocateLibraryBinding(directory, playerWorkId, moved)
	expect(relocated).toEqual({ workId: playerWorkId, directory: moved })
	const healed = await listLibrary(directory)
	// 作品本身已修复；foreignId 依旧指向没有它的工程（预期保留为 unreadable）。
	expect(healed.unreadable).toEqual([
		expect.objectContaining({ workId: foreignId, reason: 'work-not-found' }),
	])
	expect(healed.works).toHaveLength(1)
	expect(healed.works[0].project?.directory).toBe(moved)

	await expect(
		relocateLibraryBinding(directory, 'missing-work-id', moved),
	).rejects.toMatchObject({ code: 'not_found' })
})

test('library lists unreadable entries individually with reasons', async () => {
	const { directory, root } = await seedLibrary()
	// 另一部作品绑定到已被删除的工程。
	const goneId = '22222222-2222-2222-2222-222222222222'
	await writeFile(join(directory, 'projects', goneId), join(directory, 'gone'))
	// 还有一部绑定到的工程里根本没有这部作品（卷合并后的孤儿）。
	const orphanId = '33333333-3333-3333-3333-333333333333'
	await writeFile(join(directory, 'projects', orphanId), root)

	const library = await listLibrary(directory)
	expect(library.works).toHaveLength(1)
	expect(library.works[0].workId).toBe(playerWorkId)
	const byId = new Map(library.unreadable.map((entry) => [entry.workId, entry]))
	expect(byId.get(goneId)).toMatchObject({
		reason: 'missing-directory',
		directory: join(directory, 'gone'),
	})
	expect(byId.get(orphanId)).toMatchObject({
		reason: 'work-not-found',
		directory: root,
	})
	expect(library.unreadable).toHaveLength(2)
})

test('unreadable diagnosis distinguishes missing directory, plain folder and corrupted project', async () => {
	const { directory, root } = await seedLibrary()
	// 三种形状必须各归各的文案（IPC-07 的逐条修复指引）：
	// 文件夹没了是 missing-directory，文件夹还在但不是工程是 not-a-project，
	// 真工程但文件损坏是 unreadable——三者的修复动作完全不同。
	const goneId = 'aaaaaaaa-0000-0000-0000-000000000001'
	await writeFile(join(directory, 'projects', goneId), join(directory, 'gone'))
	const plainId = 'aaaaaaaa-0000-0000-0000-000000000002'
	const plain = join(directory, 'plain-folder')
	await mkdir(plain)
	await writeFile(join(directory, 'projects', plainId), plain)
	const corruptId = 'aaaaaaaa-0000-0000-0000-000000000003'
	await writeFile(join(directory, 'projects', corruptId), root)
	// 损坏一个真工程：series.json 还在，project.db 不是合法的 SQLite。
	await writeFile(join(root, 'project.db'), Buffer.from('not a sqlite db'))

	const library = await listLibrary(directory)
	// 损坏后原本健康的绑定也进了 unreadable——这正是要诊断的对象。
	const byId = new Map(library.unreadable.map((entry) => [entry.workId, entry]))
	expect(byId.get(goneId)).toMatchObject({ reason: 'missing-directory' })
	expect(byId.get(plainId)).toMatchObject({
		reason: 'not-a-project',
		directory: plain,
	})
	expect(byId.get(corruptId)).toMatchObject({
		reason: 'unreadable',
		directory: root,
	})
	expect(byId.get(playerWorkId)).toMatchObject({ reason: 'unreadable' })
	// 空文件夹里压根没有 series.json/project.db：目录存在但 ENOENT 落在
	// 工程文件上，必须是 not-a-project 而不是 missing-directory。
	expect(byId.get(plainId)?.message).not.toContain('不存在')
})

test('unreadable rows carry the binding-remembered title and old bindings stay readable', async () => {
	const { directory } = await seedLibrary()
	// 新格式绑定（目录 + 第二行作品名）指向消失的文件夹：行标题是记住的
	// 作品名而不是裸 UUID。
	const titledId = 'bbbbbbbb-0000-0000-0000-000000000001'
	await writeFile(
		join(directory, 'projects', titledId),
		`${join(directory, 'gone')}\n风之谷`,
	)
	// 老格式绑定（只有目录一行）同样可读：标题缺失时回退到 workId。
	const legacyId = 'bbbbbbbb-0000-0000-0000-000000000002'
	await writeFile(join(directory, 'projects', legacyId), join(directory, 'old'))

	const library = await listLibrary(directory)
	const byId = new Map(library.unreadable.map((entry) => [entry.workId, entry]))
	expect(byId.get(titledId)).toMatchObject({
		title: '风之谷',
		reason: 'missing-directory',
		directory: join(directory, 'gone'),
	})
	expect(byId.get(legacyId)?.title).toBeUndefined()
	expect(byId.get(legacyId)).toMatchObject({ reason: 'missing-directory' })
	// 健康的作品不受新格式影响，照常可读。
	expect(library.works).toHaveLength(1)
})

test('library sorts works by lastActivityAt descending then title', async () => {
	const { directory, root } = await seedLibrary()
	// 第二个独立工程（独立 workId 与绑定）作为从未触碰的对照组：
	// 两部作品都真实可读，排序差异只能来自 project.db 里的活动时间戳。
	const idleId = 'cccccccc-0000-0000-0000-000000000001'
	const idleRoot = join(directory, 'idle-project')
	await seedPlayerProject(
		idleRoot,
		Buffer.from('background'),
		Buffer.from('portrait'),
		idleId,
	)
	await writeFile(join(directory, 'projects', idleId), idleRoot)
	// 给玩家作品种上任务/会话时间戳：lastActivityAt 取三者最大值。
	using db = new DatabaseSync(join(root, 'project.db'))
	db.prepare(
		'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, ?, ?)',
	).run(playerWorkId, '黄昏', 0, 1000)
	db.prepare(
		'INSERT INTO task (task_id, work_id, kind, ref_id, seq, created_at, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
	).run('task-1', playerWorkId, 'chapter', 'ch1', 1, 1000, 2000, 5000)
	db.prepare(
		'INSERT INTO session (session_id, work_id, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
	).run('session-1', playerWorkId, 'chat', 1000, 3000)

	const library = await listLibrary(directory)
	expect(library.unreadable).toEqual([])
	expect(library.works.map((work) => work.workId)).toEqual([
		playerWorkId,
		idleId,
	])
	// 任务 ended_at 5000 是最大的时间戳；从未触碰的作品是 epoch 0。
	expect(library.works[0].lastActivityAt).toBe(5000)
	expect(library.works[1].lastActivityAt).toBe(0)
})

test('library.remove surfaces trashItems rejection as trashError with the binding still forgotten', async () => {
	const { directory, root } = await seedLibrary()
	const signal = new AbortController().signal
	const runtime = createCreatorRuntime({
		dataDir: directory,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		trashItems: async () => {
			throw new Error('宿主回收站不可用')
		},
	})
	try {
		// 合同的核心失败语义：回收站失败不吞也不回滚——绑定已忘掉
		// （移除本身成功），trashError 带上原因让 UI 说清文件还在原地。
		const result = (await runtime.registry.run(
			'library.remove',
			{ workId: playerWorkId, trash: true },
			signal,
		)) as { removed: true; trashed: boolean; trashError?: string }
		expect(result.trashed).toBe(false)
		expect(result.trashError).toBe('宿主回收站不可用')
		const after = await listLibrary(directory)
		expect(after.works).toEqual([])
		expect(after.unreadable).toEqual([])
		// 文件原样留在磁盘上（没有永久删除）。
		expect((await stat(root)).isDirectory()).toBe(true)
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove in a no-trash environment reports trashError without deleting anything', async () => {
	const { directory, root } = await seedLibrary()
	const signal = new AbortController().signal
	// trashItems 缺省 = 当前环境没有系统回收站（dev bridge、无 secret
	// service 的 Linux）：绝不能为了卸载干净而永久删除。
	const runtime = createCreatorRuntime({
		dataDir: directory,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	try {
		const result = (await runtime.registry.run(
			'library.remove',
			{ workId: playerWorkId, trash: true },
			signal,
		)) as { removed: true; trashed: boolean; trashError?: string }
		expect(result.trashed).toBe(false)
		expect(result.trashError).toBe('当前环境没有系统回收站')
		expect((await stat(root)).isDirectory()).toBe(true)
		expect((await listLibrary(directory)).works).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove/library.relocate round trip through the command registry', async () => {
	const { directory, root } = await seedLibrary()
	const signal = new AbortController().signal
	// trashItems 用假的回收站：移动进 /tmp 下的 trash 目录，绝不碰真实回收站。
	const trashed: string[] = []
	// library.changed 事件是共享书库 store 跨路由实时性的依靠
	// （播放器在 AppShell 之外调不到 refresh()）：remove/relocate
	// 必须各广播一次。
	const emitted: string[] = []
	const runtime = createCreatorRuntime({
		dataDir: directory,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: (frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'library.changed'
			)
				emitted.push(frame.envelope.event.payload.workId ?? '')
		},
		trashItems: async (paths) => {
			for (const path of paths) {
				const trashDir = join(directory, 'trash')
				await mkdir(trashDir, { recursive: true })
				await rename(path, join(trashDir, path.split('/').pop() ?? 'item'))
				trashed.push(path)
			}
		},
	})
	try {
		const relocate = (await runtime.registry.run(
			'library.relocate',
			{ workId: playerWorkId, directory: root },
			signal,
		)) as { workId: string; directory: string }
		expect(relocate.workId).toBe(playerWorkId)

		// trash: false — 文件保留，绑定消失，书库清空。
		const kept = (await runtime.registry.run(
			'library.remove',
			{ workId: playerWorkId },
			signal,
		)) as { removed: true; trashed: boolean }
		expect(kept.trashed).toBe(false)
		expect(trashed).toEqual([])
		const afterKeep = await listLibrary(directory)
		expect(afterKeep.works).toEqual([])

		// 恢复绑定后 trash: true —— 工程文件夹进（假）回收站。
		await writeFile(join(directory, 'projects', playerWorkId), root)
		const trashedResult = (await runtime.registry.run(
			'library.remove',
			{ workId: playerWorkId, trash: true },
			signal,
		)) as { removed: true; trashed: boolean; trashError?: string }
		expect(trashedResult.trashError).toBeUndefined()
		expect(trashedResult.trashed).toBe(true)
		expect(trashed).toEqual([root])

		// 事件断言：relocate 一次、remove 两次（trash: false 与 trash: true），
		// 每次 payload 都带上发生变化的 workId；顺序即命令顺序。
		expect(emitted).toEqual([playerWorkId, playerWorkId, playerWorkId])

		await expect(
			runtime.registry.run('library.remove', { workId: playerWorkId }, signal),
		).rejects.toMatchObject({ code: 'not_found' })
		// 失败路径绝不广播：书库成员没有变化，事件数保持不变。
		expect(emitted).toHaveLength(3)
	} finally {
		await runtime.shutdown()
	}
})

test('listLibrary exposes mainVisual cache path and version, updating when redrawn', async () => {
	const { directory, root } = await seedLibrary()
	const withoutVisual = await listLibrary(directory)
	expect(withoutVisual.works[0]?.mainVisual).toBeUndefined()

	const visualRelPath = `volumes/v1/works/${playerWorkId}/assets/style/main-visual.webp`
	await mkdir(join(root, `volumes/v1/works/${playerWorkId}/assets/style`), {
		recursive: true,
	})
	await writeFile(join(root, visualRelPath), Buffer.from('main-visual-v1'))
	const first = await listLibrary(directory)
	expect(first.works[0]?.mainVisual).toEqual({
		src: expect.stringMatching(/^production\/[a-f0-9]{64}\.webp$/),
		version: expect.any(Number),
	})
	const firstMainVisual = first.works[0]?.mainVisual
	if (!firstMainVisual) throw new Error('Expected mainVisual in library entry')
	expect(
		(await stat(join(directory, 'cache', firstMainVisual.src))).isFile(),
	).toBe(true)

	await writeFile(
		join(root, visualRelPath),
		Buffer.from('main-visual-v2-updated'),
	)
	const second = await listLibrary(directory)
	expect(second.works[0]?.mainVisual?.src).toMatch(
		/^production\/[a-f0-9]{64}\.webp$/,
	)
	expect(second.works[0]?.mainVisual?.src).not.toBe(firstMainVisual.src)
})

test('listLibrary separates mainVisual cache entries across projects with identical relative path, mtime and size', async () => {
	const { directory, root: projectA } = await seedLibrary()

	const secondWorkId = '22222222-2222-4222-8222-222222222222'
	const projectB = join(directory, 'project-b')
	using createdB = await Project.create(projectB, {
		formatVersion,
		seriesId: 'series-b',
		title: '系列乙',
		volumeIds: ['v1'],
	})
	createdB.tasks.registerWork({ workId: secondWorkId, title: '作品乙' })
	await createdB.write(projectFiles.volume('v1'), {
		formatVersion,
		volumeId: 'v1',
		title: '卷一',
		workIds: [secondWorkId],
	})
	await createdB.write(projectFiles.work('v1', secondWorkId), {
		formatVersion,
		workId: secondWorkId,
		title: '作品乙',
		version: 0,
		appVersion: '0.1.0',
		minReaderVersion: 1,
		language: 'zh',
		chapterIds: ['ch0001'],
		settings: defaultWorkSettings(),
	})
	await createdB.write(
		projectFiles.chapter({
			volumeId: 'v1',
			workId: secondWorkId,
			chapterId: 'ch0001',
		}),
		{
			formatVersion,
			chapterId: 'ch0001',
			title: '第一章',
			sceneIds: [],
			paragraphIds: ['p0001'],
			cg: [],
		},
	)
	await createdB.writeFile(projectFiles.chapterText('ch0001'), '雨夜。\n')
	await createdB.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [{ id: 'style', status: 'confirmed', description: '厚涂' }],
	})

	using openedA = await Project.open(projectA)
	await openedA.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [{ id: 'style', status: 'confirmed', description: '水彩' }],
	})

	const sharedRelPath = 'assets/style/main-visual.webp'
	const bytesA = Buffer.from('visual-project-a')
	const bytesB = Buffer.from('visual-project-b')
	expect(bytesA.length).toBe(bytesB.length)

	const pathA = join(projectA, sharedRelPath)
	const pathB = join(projectB, sharedRelPath)
	await mkdir(join(pathA, '..'), { recursive: true })
	await mkdir(join(pathB, '..'), { recursive: true })
	await writeFile(pathA, bytesA)
	await writeFile(pathB, bytesB)
	const fixedTime = new Date(1_700_000_000_000)
	await utimes(pathA, fixedTime, fixedTime)
	await utimes(pathB, fixedTime, fixedTime)

	// First listLibrary populates memo for project A before project B is bound
	const onlyA = await listLibrary(directory)
	const srcA = onlyA.works[0]?.mainVisual?.src
	expect(srcA).toMatch(/^production\/[a-f0-9]{64}\.webp$/)

	await writeFile(join(directory, 'projects', secondWorkId), projectB)
	const both = await listLibrary(directory)
	const workA = both.works.find((work) => work.workId === playerWorkId)
	const workB = both.works.find((work) => work.workId === secondWorkId)
	expect(workA?.mainVisual?.src).toBe(srcA)
	expect(workB?.mainVisual?.src).toMatch(/^production\/[a-f0-9]{64}\.webp$/)
	expect(workB?.mainVisual?.src).not.toBe(srcA)
})
