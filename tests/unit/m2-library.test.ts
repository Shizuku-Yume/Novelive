import { existsSync } from 'node:fs'
import {
	chmod,
	cp,
	mkdir,
	mkdtemp,
	readFile,
	rename,
	rm,
	stat,
	symlink,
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
import { createCreatorRuntime } from '../../packages/creator/src/app/host'
import { Project } from '../../packages/creator/src/project'
import {
	listLibrary,
	relocateLibraryBinding,
	removeLibraryBinding,
} from '../../packages/creator/src/project/library'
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
		"INSERT INTO work (work_id, volume_id, title, status, revision, metadata_json, created_at, updated_at) VALUES (?, 'v1', ?, 'idle', 1, '{}', ?, ?)",
	).run(playerWorkId, '黄昏', 1000, 1000)
	db.prepare(
		"INSERT INTO session(session_id, work_id, role, anchor_kind, anchor_id, title, status, origin, created_at, updated_at) VALUES ('s1', ?, 'writer', 'chapter','ch0001','编辑', 'idle', 'user', 1000, 5000)",
	).run(playerWorkId)
	const library = await listLibrary(directory)
	expect(library.unreadable).toEqual([])
	expect(library.works.map((work) => work.workId)).toEqual([
		playerWorkId,
		idleId,
	])
	// 会话 updated_at 5000 是最大的时间戳；从未触碰的作品是 epoch 0。
	expect(library.works[0].lastActivityAt).toBe(5000)
	expect(library.works[1].lastActivityAt).toBe(0)
})

function libraryHost(directory: string) {
	const events: string[] = []
	const trashCalls: string[] = []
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
				events.push(frame.envelope.event.payload.workId ?? '')
		},
		trashItems: async (paths) => {
			trashCalls.push(...paths)
		},
	})
	return { runtime, events, trashCalls, signal: new AbortController().signal }
}

test('library.remove 缺省只解绑定；重新绑定仍能读到原工程', async () => {
	const { directory, root } = await seedLibrary()
	const { runtime, events, trashCalls, signal } = libraryHost(directory)
	try {
		await expect(
			runtime.registry.run(
				'library.relocate',
				{ workId: playerWorkId, directory: root },
				signal,
			),
		).resolves.toEqual({ workId: playerWorkId, directory: root })
		await expect(
			runtime.registry.run('library.remove', { workId: playerWorkId }, signal),
		).resolves.toEqual({ removed: true, removedWorkIds: [playerWorkId] })
		expect(await listLibrary(directory)).toEqual({ works: [], unreadable: [] })
		expect((await stat(root)).isDirectory()).toBe(true)
		expect(events).toEqual([playerWorkId, playerWorkId])
		expect(trashCalls).toEqual([])
		await expect(
			runtime.registry.run('library.remove', { workId: playerWorkId }, signal),
		).rejects.toMatchObject({ code: 'not_found' })
		expect(events).toHaveLength(2)
		await writeFile(join(directory, 'projects', playerWorkId), root)
		expect((await listLibrary(directory)).works[0]?.workId).toBe(playerWorkId)
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove 显式删除真实工程，不走回收站', async () => {
	const { directory, root } = await seedLibrary()
	const { runtime, events, trashCalls, signal } = libraryHost(directory)
	try {
		await expect(
			runtime.registry.run(
				'library.remove',
				{ workId: playerWorkId, deleteProject: root },
				signal,
			),
		).resolves.toEqual({ removed: true, removedWorkIds: [playerWorkId] })
		expect(existsSync(root)).toBe(false)
		expect(existsSync(join(directory, 'projects', playerWorkId))).toBe(false)
		expect(events).toEqual([playerWorkId])
		expect(trashCalls).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove 拒绝普通目录、不同作品、路径越界，保留绑定且不发事件', async () => {
	const { directory, root } = await seedLibrary()
	const plain = join(directory, 'plain')
	await mkdir(plain)
	const otherId = 'cccccccc-0000-0000-0000-000000000001'
	const binding = join(directory, 'projects', playerWorkId)
	const otherBinding = join(directory, 'projects', otherId)
	await writeFile(otherBinding, root)
	const { runtime, events, signal } = libraryHost(directory)
	const remove = (workId: string, deleteProject = root) =>
		runtime.registry.run('library.remove', { workId, deleteProject }, signal)
	try {
		await expect(remove(playerWorkId, plain)).rejects.toMatchObject({
			code: 'not-a-project',
		})
		await writeFile(binding, plain)
		await expect(remove(playerWorkId, plain)).rejects.toMatchObject({
			code: 'not-a-project',
		})
		expect(existsSync(plain)).toBe(true)
		expect(await readFile(binding, 'utf8')).toBe(plain)
		await expect(remove(otherId)).rejects.toMatchObject({
			code: 'work-not-found',
		})
		expect(await readFile(otherBinding, 'utf8')).toBe(root)
		const rawParentPath = `${plain}/../project`
		await writeFile(binding, rawParentPath)
		await expect(remove(playerWorkId)).rejects.toMatchObject({
			code: 'not-a-project',
		})
		expect(await readFile(binding, 'utf8')).toBe(rawParentPath)
		const outside = join(directory, 'outside-binding')
		await writeFile(outside, root)
		await expect(remove('../outside-binding')).rejects.toBeDefined()
		expect(await readFile(outside, 'utf8')).toBe(root)
		expect(existsSync(root)).toBe(true)
		expect(events).toEqual([])
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove 一次清除同工程两个卷的绑定，关闭两边的编辑器，保留其他工程', async () => {
	const { directory, root } = await seedLibrary()
	const otherVolume = 'v2'
	const second = 'dddddddd-0000-0000-0000-000000000002'
	const other = 'dddddddd-0000-0000-0000-000000000003'
	const otherRoot = join(directory, 'other-project')
	await seedPlayerProject(
		otherRoot,
		Buffer.from('other'),
		Buffer.from('other'),
		other,
	)
	const firstRef = { workId: playerWorkId, volumeId: 'v1', chapterId: 'ch1' }
	const secondRef = { workId: second, volumeId: otherVolume, chapterId: 'ch1' }
	{
		using project = await Project.open(root)
		const series = await project.read(projectFiles.series)
		await project.write(projectFiles.series, {
			...series,
			volumeIds: ['v1', otherVolume],
		})
		await project.write(projectFiles.volume(otherVolume), {
			formatVersion,
			volumeId: otherVolume,
			title: '卷二',
			workIds: [second],
		})
		const work = await project.read(projectFiles.work('v1', playerWorkId))
		await project.write(projectFiles.work(otherVolume, second), {
			...work,
			workId: second,
		})
		await project.writeFile(projectFiles.chapterText('ch1'), '黄昏庭院。\n')
		const chapter = await project.read(projectFiles.chapter(firstRef))
		await project.write(projectFiles.chapter(secondRef), {
			...chapter,
			sceneIds: [],
		})
	}
	const alias = join(directory, 'project-alias')
	await symlink(root, alias, 'junction')
	await writeFile(join(directory, 'projects', second), alias)
	await writeFile(join(directory, 'projects', other), otherRoot)

	const { runtime, events, signal } = libraryHost(directory)
	try {
		const open = (workId: string) =>
			runtime.registry.run(
				'editor.open',
				{ workId, chapterId: 'ch1' },
				signal,
			) as Promise<{ editorId: string }>
		const editors = await Promise.all([open(playerWorkId), open(second)])
		await expect(
			runtime.registry.run('library.remove', { workId: playerWorkId }, signal),
		).resolves.toEqual({ removed: true, removedWorkIds: [playerWorkId] })
		expect(
			(await listLibrary(directory)).works.map(({ workId }) => workId),
		).toEqual(expect.arrayContaining([second, other]))
		expect(existsSync(root)).toBe(true)
		// 恢复第一卷绑定并重新打开编辑器，再一次删除整个工程。
		await writeFile(join(directory, 'projects', playerWorkId), root)
		editors[0] = await open(playerWorkId)
		await expect(
			runtime.registry.run(
				'library.remove',
				{ workId: playerWorkId, deleteProject: root },
				signal,
			),
		).resolves.toEqual({
			removed: true,
			removedWorkIds: [playerWorkId, second],
		})
		expect(existsSync(root)).toBe(false)
		expect(existsSync(otherRoot)).toBe(true)
		expect(
			(await listLibrary(directory)).works.map(({ workId }) => workId),
		).toEqual([other])
		expect((await listLibrary(directory)).unreadable).toEqual([])
		expect(events).toEqual([playerWorkId, playerWorkId, second])
		for (const [i, { editorId }] of editors.entries()) {
			const workId = i === 0 ? playerWorkId : second
			await expect(
				runtime.registry.run(
					'editor.close',
					{ editorId, workId, chapterId: 'ch1' },
					signal,
				),
			).rejects.toMatchObject({ code: 'not_found' })
		}
	} finally {
		await runtime.shutdown()
	}
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
	'library.remove 文件系统拒绝时保留工程、绑定和事件状态',
	async () => {
		const { directory, root } = await seedLibrary()
		const parent = join(directory, 'protected')
		const project = join(parent, 'project')
		const binding = join(directory, 'projects', playerWorkId)
		await mkdir(parent)
		await rename(root, project)
		await writeFile(binding, project)
		const { runtime, events, signal } = libraryHost(directory)
		await chmod(parent, 0o555)
		try {
			await expect(
				runtime.registry.run(
					'library.remove',
					{ workId: playerWorkId, deleteProject: project },
					signal,
				),
			).rejects.toMatchObject({ code: 'EACCES' })
			expect(await readFile(binding, 'utf8')).toBe(project)
			expect((await listLibrary(directory)).works[0]?.workId).toBe(playerWorkId)
			expect(events).toEqual([])
		} finally {
			await chmod(parent, 0o755)
			await runtime.shutdown()
		}
	},
)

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
	createdB.registerWork({ workId: secondWorkId, title: '作品乙' })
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
