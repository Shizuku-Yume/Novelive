import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import type { CommandOutput } from '../../packages/creator/src/contract'
import { importTxtProject } from '../../packages/creator/src/import/wizard'
import { createCreatorRuntime } from '../../packages/creator/src/runtime'
import { mergeVolume } from '../../packages/ui/src/pages/import/layout'
import { model } from '../fixtures/cassettes/m2-chat/fixture'
import { createTestCipher } from '../fixtures/test-cipher'

/**
 * CON-2：卷合并丢弃的作品被释放后，runtime 必须关掉挂在该 workId 上的
 * 聊天／编辑器会话。验证路径是真实的释放链：
 * `import.revise`（mergeVolume 丢卷）→ `service.forget` + `releaseWorkSessions`
 * → 之后该 workId 不再命中释放前的缓存会话，而是以 not_found 失败。
 */

const fixture = new URL(
	'../fixtures/source/txt/multivolume.txt',
	import.meta.url,
)
const temporary: string[] = []
afterEach(async () => {
	for (const directory of temporary.splice(0))
		await rm(directory, { recursive: true, force: true })
})

async function setup() {
	const dir = await mkdtemp(join(tmpdir(), 'novelive-release-sessions-'))
	temporary.push(dir)
	const folder = join(dir, 'import')
	await mkdir(folder, { recursive: true })
	const view = await importTxtProject({
		sourcePath: fixture.pathname,
		folder,
		title: '风',
		references: [],
	})
	if (view.status !== 'ready') throw new Error('expected a project')
	const runtime = createCreatorRuntime({
		dataDir: dir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	await runtime.config.update({
		models: { main: { ...model, maxOutputTokens: 128, inheritFast: false } },
	})
	// 绑定全部三个作品（与 runtime importSource 的 register 相同）。
	await mkdir(join(dir, 'projects'), { recursive: true })
	for (const workId of view.workIds)
		await writeFile(join(dir, 'projects', workId), view.projectDir)
	return { dir, view, runtime, signal: new AbortController().signal }
}

/**
 * 播放器加载需要章节已发布：刚导入的工程还没开始制作，章节里没有
 * 已编译场景。这里直接把 chapter.json 打上 published 标记（章节文档
 * 模式本身就允许这个字段），让播放器加载能够成功——测试关心的是
 * 释放在加载在途时的行为，不是制作流水线。
 */
async function publishChapters(projectDir: string, workId: string) {
	const volume = `volumes/v0003/works/${workId}`
	const work = JSON.parse(
		await readFile(join(projectDir, `${volume}/work.json`), 'utf8'),
	) as { chapterIds: string[] }
	for (const chapterId of work.chapterIds) {
		const chapterPath = join(
			projectDir,
			`${volume}/chapters/${chapterId}/chapter.json`,
		)
		const chapter = JSON.parse(await readFile(chapterPath, 'utf8')) as {
			published?: boolean
		}
		chapter.published = true
		await writeFile(chapterPath, JSON.stringify(chapter))
	}
	return work.chapterIds
}

test('an in-flight player load is settled typed across the revise-merge release', async () => {
	const { view, runtime, signal } = await setup()
	try {
		const droppedWorkId = view.workIds[2]
		const preMergeChapterIds = await publishChapters(
			view.projectDir,
			droppedWorkId,
		)
		// 启动播放器章节加载但不等待：卷合并的释放被移到了文件交换之前
		// （CON-2 顺序修复），在途加载必然在文件搬动前被作废——不存在
		// 「落地早于作废」的竞态窗口，结局是确定性的 typed cancelled，
		// 绝不许把跨越合并写窗口拼出来的数据或裸 ENOENT 交给调用方。
		const load = runtime.registry.run(
			'production.playerChapter',
			{ workId: droppedWorkId },
			signal,
		)
		const outcome = load.then(
			(value) => ({ kind: 'resolved' as const, value }),
			(error) => ({ kind: 'rejected' as const, error }),
		)
		const revised = (await runtime.registry.run(
			'import.revise',
			{ projectDir: view.projectDir, layout: mergeVolume(view.layout, 2) },
			signal,
		)) as { status: string }
		expect(revised.status).toBe('ready')

		// 释放先于文件交换：加载落地时作废标记已立，结果一律折算成
		// typed cancelled（UI 的 latest-wins 生成计数会丢掉它并可以重试）。
		const settled = await outcome
		if (settled.kind === 'resolved') {
			// 唯一的合法落地路径是读取全程在作废之前完成——数据必须是
			// 被丢弃第三卷的完整释放前章节，证明它不是合并后的拼合产物。
			const loaded = settled.value as CommandOutput<'production.playerChapter'>
			expect(loaded.chapters.map((chapter) => chapter.chapterId)).toEqual(
				preMergeChapterIds,
			)
		} else {
			const failure = settled.error as { code?: string }
			expect(failure.code).toBe('cancelled')
		}
		// 释放完成后绑定已遗忘：之后的加载一律 typed not_found，
		// 绝不命中释放前的任何缓存。
		await expect(
			runtime.registry.run(
				'production.playerChapter',
				{ workId: droppedWorkId },
				signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('library.remove waits for an in-flight player load and settles it typed cancelled', async () => {
	const { view, runtime, signal } = await setup()
	try {
		const workId = view.workIds[2]
		await publishChapters(view.projectDir, workId)
		// 同步顺序保证加载在 remove 开始时真的在途：文件 IO 不可能在
		// 零个事件循环回合内落地，所以 release 的账本必然 invalidate 它。
		// 这是确定性的——remove 必须等这次加载 settle 才返回，
		// 加载则以 typed cancelled 失败（结果作废，绝不交付半读状态）。
		const load = runtime.registry.run(
			'production.playerChapter',
			{ workId },
			signal,
		)
		const removed = runtime.registry.run(
			'library.remove',
			{ workId, trash: false },
			signal,
		)
		await expect(load).rejects.toMatchObject({ code: 'cancelled' })
		await expect(removed).resolves.toMatchObject({ removed: true })
		await expect(
			runtime.registry.run('production.playerChapter', { workId }, signal),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('dropping a volume in import.revise closes the chat session of the released work', async () => {
	const { view, runtime, signal } = await setup()
	try {
		const droppedWorkId = view.workIds[2]
		// 给即将被丢弃的作品打开聊天会话：缓存进 runtime 的 chats 表。
		const created = (await runtime.registry.run(
			'chat.create',
			{ workId: droppedWorkId },
			signal,
		)) as { session: { sessionId: string } }
		expect(created.session.sessionId).toBeTruthy()

		// 经 runtime 的 import.revise 合并掉第三卷：dropped 回调触发
		// service.forget + releaseWorkSessions（CON-2 的释放链）。
		const revised = (await runtime.registry.run(
			'import.revise',
			{ projectDir: view.projectDir, layout: mergeVolume(view.layout, 2) },
			signal,
		)) as { status: string }
		expect(revised.status).toBe('ready')

		// 释放后绑定删除、会话关闭：再次 chat.get 以 not_found 失败，
		// 而不是命中释放前的缓存会话继续对着不存在的绑定跑。
		await expect(
			runtime.registry.run(
				'chat.get',
				{ workId: droppedWorkId, sessionId: created.session.sessionId },
				signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
	} finally {
		await runtime.shutdown()
	}
})

test('dropping a volume in import.revise closes the editor session of the released work', async () => {
	const { view, runtime, signal } = await setup()
	try {
		const droppedWorkId = view.workIds[2]
		// 被丢弃作品（第三卷）的第一章：editor.open 需要真实存在的章节。
		const workJson = JSON.parse(
			await readFile(
				join(view.projectDir, `volumes/v0003/works/${droppedWorkId}/work.json`),
				'utf8',
			),
		) as { chapterIds: string[] }
		const chapterId = workJson.chapterIds[0]
		// 打开编辑器会话（缓存 editorWorks 条目）。
		const firstOpen = (await runtime.registry.run(
			'editor.open',
			{ workId: droppedWorkId, chapterId },
			signal,
		)) as { editorId: string }
		expect(firstOpen.editorId).toBeTruthy()

		const revised = (await runtime.registry.run(
			'import.revise',
			{ projectDir: view.projectDir, layout: mergeVolume(view.layout, 2) },
			signal,
		)) as { status: string }
		expect(revised.status).toBe('ready')

		// 释放后 editorWorks 缓存清空：再次 editor.open 走 binding 读取，
		// 以 not_found 失败——而不是命中释放前的缓存继续编辑。
		await expect(
			runtime.registry.run(
				'editor.open',
				{ workId: droppedWorkId, chapterId },
				signal,
			),
		).rejects.toMatchObject({ code: 'not_found' })
		// 书库也不再列出被丢弃的作品。
		const after = (await runtime.registry.run('library.list', {}, signal)) as {
			works: { workId: string }[]
		}
		expect(after.works.map((entry) => entry.workId)).not.toContain(
			droppedWorkId,
		)
	} finally {
		await runtime.shutdown()
	}
})
