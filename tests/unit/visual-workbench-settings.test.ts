import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	defaultWorkSettings,
	formatVersion,
	migrateWorkSettings,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { SchedulerHost } from '../../packages/creator/src/scheduler/chapter/host'
import { maybePublish } from '../../packages/creator/src/scheduler/chapter/publish'
import type { ProductionWorker } from '../../packages/creator/src/scheduler/chapter/types'

/**
 * 视觉设定工作台的作品设置（visual-direction 任务 06）：
 * `autoFinalize`（默认关，取代「已有参考图时停在确认点 1」）与
 * `confirmFirstChapter`（默认开，确认点 2 的开关）。覆盖默认值、
 * 旧字段迁移映射与 publish 对 confirmFirstChapter 的开/关行为。
 */

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const volumeId = 'v0001'
const chapterId = 'ch0001'
let directory: string

afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
})

async function fixture(settings: Record<string, unknown>) {
	directory = await mkdtemp(join(tmpdir(), 'novelive-visual-settings-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '灯火',
		volumeIds: [volumeId],
	})
	try {
		await project.write(projectFiles.volume(volumeId), {
			formatVersion,
			volumeId,
			title: '卷一',
			workIds: [workId],
		})
		await project.write(projectFiles.work(volumeId, workId), {
			formatVersion,
			workId,
			title: '灯火',
			version: 0,
			appVersion: '0.1.0',
			minReaderVersion: 1,
			language: 'zh',
			chapterIds: [chapterId],
			settings: { ...defaultWorkSettings(), ...settings } as WorkSettings,
		})
		return project
	} catch (error) {
		project.close()
		throw error
	}
}

test('defaultWorkSettings: autoFinalize off, confirmFirstChapter on', () => {
	const settings = defaultWorkSettings()
	expect(settings.autoFinalize).toBe(false)
	expect(settings.confirmFirstChapter).toBe(true)
	// 旧字段不再出现在默认设置里。
	expect(settings).not.toHaveProperty('confirmWithReferences')
})

test('migration: legacy confirmWithReferences false maps to autoFinalize true', () => {
	const legacy = {
		...defaultWorkSettings(),
		confirmWithReferences: false,
	} as unknown as WorkSettings
	delete (legacy as Record<string, unknown>).autoFinalize
	const migrated = migrateWorkSettings(legacy)
	// 旧「不停在确认点 1」与「自动定稿」同义（decisions 2026-12-06）。
	expect(migrated.autoFinalize).toBe(true)
	expect(migrated.confirmFirstChapter).toBe(true)
	expect(migrated).not.toHaveProperty('confirmWithReferences')
})

test('migration: legacy confirmWithReferences true maps to autoFinalize false', () => {
	const legacy = {
		...defaultWorkSettings(),
		confirmWithReferences: true,
	} as unknown as WorkSettings
	delete (legacy as Record<string, unknown>).autoFinalize
	const migrated = migrateWorkSettings(legacy)
	expect(migrated.autoFinalize).toBe(false)
	expect(migrated).not.toHaveProperty('confirmWithReferences')
})

test('migration: absent legacy field keeps current values and is idempotent', () => {
	const current = {
		...defaultWorkSettings(),
		autoFinalize: true,
		confirmFirstChapter: false,
	}
	const migrated = migrateWorkSettings(current)
	expect(migrated).toEqual(current)
	// 幂等：再迁移一次结果不变。
	expect(migrateWorkSettings(migrated)).toEqual(current)
})

test('migration: legacy field coexisting with autoFinalize yields to the new field', () => {
	const halfMigrated = {
		...defaultWorkSettings(),
		autoFinalize: false,
		confirmWithReferences: false,
	} as unknown as WorkSettings
	const migrated = migrateWorkSettings(halfMigrated)
	// 半迁移状态以新字段为准，旧字段只负责退场。
	expect(migrated.autoFinalize).toBe(false)
	expect(migrated).not.toHaveProperty('confirmWithReferences')
})

test('old project work.json still reads: legacy field migrates at the read boundary', async () => {
	using project = await fixture({})
	// 把一个旧版 work.json 直接写回磁盘（绕过 schema 写入路径，模拟旧工程）：
	// 设置里没有 autoFinalize / confirmFirstChapter，只有已删除的旧字段。
	const file = projectFiles.work(volumeId, workId)
	const document = JSON.parse(
		await project.readFile(file.path).then((b) => b.toString('utf8')),
	)
	delete document.settings.autoFinalize
	delete document.settings.confirmFirstChapter
	document.settings.confirmWithReferences = false
	await writeFile(
		join(project.root, file.path),
		`${JSON.stringify(document, null, '\t')}\n`,
		'utf8',
	)
	const work = await project.read(file)
	expect(work.settings.autoFinalize).toBe(true)
	expect(work.settings.confirmFirstChapter).toBe(true)
	expect(work.settings).not.toHaveProperty('confirmWithReferences')
})

test('old project with default legacy field (true) reads as autoFinalize off', async () => {
	using project = await fixture({})
	const file = projectFiles.work(volumeId, workId)
	const document = JSON.parse(
		await project.readFile(file.path).then((b) => b.toString('utf8')),
	)
	delete document.settings.autoFinalize
	delete document.settings.confirmFirstChapter
	document.settings.confirmWithReferences = true
	await writeFile(
		join(project.root, file.path),
		`${JSON.stringify(document, null, '\t')}\n`,
		'utf8',
	)
	const work = await project.read(file)
	expect(work.settings.autoFinalize).toBe(false)
	expect(work.settings.confirmFirstChapter).toBe(true)
})

/** 最小的发布场景：一章任务 hard deps 全 done、phase await_draw。 */
function publishFixture(confirmFirstChapter: boolean | undefined) {
	const db = new DatabaseSync(':memory:')
	db.exec(`
		CREATE TABLE work (
			work_id TEXT PRIMARY KEY, title TEXT NOT NULL, queue_pos INTEGER NOT NULL,
			status TEXT NOT NULL DEFAULT 'queued', pause_reason TEXT,
			awaiting_task TEXT, settings_rev INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL
		) STRICT;
		CREATE TABLE task (
			task_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL,
			ref_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
			phase TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0,
			seq INTEGER NOT NULL UNIQUE, attempts INTEGER NOT NULL DEFAULT 0,
			desensitized INTEGER NOT NULL DEFAULT 0,
			error_type TEXT, input_hash TEXT, settings_rev INTEGER,
			run_id TEXT, started_at INTEGER, ended_at INTEGER,
			starts INTEGER NOT NULL DEFAULT 0, done_once INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL
		) STRICT;
		CREATE TABLE task_dep (
			task_id TEXT NOT NULL, depends_on TEXT NOT NULL,
			soft INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (task_id, depends_on)
		) STRICT;
		CREATE TABLE chapter (
			work_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
			ord INTEGER NOT NULL, volume_ord INTEGER NOT NULL DEFAULT 0,
			user_state TEXT NOT NULL DEFAULT 'waiting',
			flagged INTEGER NOT NULL DEFAULT 0, prioritized INTEGER NOT NULL DEFAULT 0,
			placeholder INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (work_id, chapter_id)
		) STRICT;
		CREATE TABLE asset (
			work_id TEXT NOT NULL, asset_key TEXT NOT NULL, kind TEXT NOT NULL,
			base_key TEXT, status TEXT NOT NULL DEFAULT 'pending',
			draw_count INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
			chapter_id TEXT,
			PRIMARY KEY (work_id, asset_key)
		) STRICT;
	`)
	db.prepare(
		`INSERT INTO work (work_id, title, queue_pos, status, created_at)
		VALUES (?, '灯火', 1, 'active', 0)`,
	).run(workId)
	// 两章：第一章（ord 1，最小 ord）是发布触发者；第二章还在做。
	db.prepare(
		`INSERT INTO chapter (work_id, chapter_id, ord) VALUES (?, 'ch0001', 1)`,
	).run(workId)
	db.prepare(
		`INSERT INTO chapter (work_id, chapter_id, ord) VALUES (?, 'ch0002', 2)`,
	).run(workId)
	for (const [taskId, chapterRef, seq, status, phase] of [
		['task-ch1', 'ch0001', 1, 'queued', 'await_draw'],
		['task-ch2', 'ch0002', 2, 'running', 'write'],
	] as const) {
		db.prepare(
			`INSERT INTO task (task_id, work_id, kind, ref_id, status, phase, seq, created_at)
			VALUES (?, ?, 'chapter', ?, ?, ?, ?, 0)`,
		).run(taskId, workId, chapterRef, status, phase, seq)
	}
	const worker = {} as ProductionWorker
	const host = new SchedulerHost(db, worker, {
		now: () => 1000,
		confirmFirstChapter:
			confirmFirstChapter === undefined ? undefined : () => confirmFirstChapter,
	})
	return { db, host }
}

test('publish: confirmFirstChapter on (default) pauses the work for confirmation', () => {
	const { db, host } = publishFixture(true)
	const published = maybePublish(host, 'task-ch1')
	expect(published).toEqual({ workId, chapterId: 'ch0001' })
	const work = db
		.prepare('SELECT status, pause_reason FROM work WHERE work_id = ?')
		.get(workId) as { status: string; pause_reason: string | null }
	expect(work.status).toBe('awaiting_confirm')
	expect(work.pause_reason).toBe('confirm_first')
	// 章节本身照常发布。
	const chapter = db
		.prepare(
			'SELECT user_state FROM chapter WHERE work_id = ? AND chapter_id = ?',
		)
		.get(workId, 'ch0001') as { user_state: string }
	expect(chapter.user_state).toBe('published')
	db.close()
})

test('publish: confirmFirstChapter absent accessor defaults to on', () => {
	const { db, host } = publishFixture(undefined)
	maybePublish(host, 'task-ch1')
	const work = db
		.prepare('SELECT status, pause_reason FROM work WHERE work_id = ?')
		.get(workId) as { status: string; pause_reason: string | null }
	expect(work.status).toBe('awaiting_confirm')
	expect(work.pause_reason).toBe('confirm_first')
	db.close()
})

test('publish: confirmFirstChapter off keeps producing, never enters pending confirm (W7)', () => {
	const { db, host } = publishFixture(false)
	const published = maybePublish(host, 'task-ch1')
	expect(published).toEqual({ workId, chapterId: 'ch0001' })
	const work = db
		.prepare('SELECT status, pause_reason FROM work WHERE work_id = ?')
		.get(workId) as { status: string; pause_reason: string | null }
	// 第一章发布后不停：作品保持 active（第二章还在制作），绝不进 confirm_first。
	expect(work.status).toBe('active')
	expect(work.pause_reason).toBeNull()
	const chapter = db
		.prepare(
			'SELECT user_state FROM chapter WHERE work_id = ? AND chapter_id = ?',
		)
		.get(workId, 'ch0001') as { user_state: string }
	expect(chapter.user_state).toBe('published')
	db.close()
})

test('publish: confirmFirstChapter off and last chapter done marks the work done', () => {
	const { db, host } = publishFixture(false)
	// 让第二章也结束：发布的是唯一未完成任务，作品直接 done。
	db.prepare(
		`UPDATE task SET status = 'done', phase = 'done' WHERE task_id = 'task-ch2'`,
	).run()
	maybePublish(host, 'task-ch1')
	const work = db
		.prepare('SELECT status, pause_reason FROM work WHERE work_id = ?')
		.get(workId) as { status: string; pause_reason: string | null }
	expect(work.status).toBe('done')
	expect(work.pause_reason).toBeNull()
	db.close()
})

test('work.getSettings reads and round-trips settings with no chapter file on disk', async () => {
	// 视觉待定稿期间第一章行/文件尚未提交（m2 修复）：设置读写不借道
	// editor.snapshot 的章节路径——work.json 直读，修订号直接喂写回。
	const project = await fixture({ autoFinalize: false })
	try {
		const { readSettings, saveSettings } = await import(
			'../../packages/creator/src/editor/rules/settings'
		)
		// 章节文件确实不存在（fixture 只写 work.json）——借道章节路径的
		// 读取在这里必抛，本测试的存在即证明新路径不经过它。work 行由
		// 入库/绑定流程写（fixture 不走那条路），这里直插一行模拟。
		project.database
			.prepare(
				'INSERT INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, 1)',
			)
			.run(workId, '灯火')
		const read = await readSettings(project, volumeId, { workId })
		expect(read.settings.autoFinalize).toBe(false)
		expect(read.revision.length).toBeGreaterThan(0)
		const saved = await saveSettings(project, volumeId, {
			workId,
			revision: read.revision,
			settings: { ...read.settings, autoFinalize: true },
		})
		expect(saved.settings.autoFinalize).toBe(true)
		// 写回后的重读拿到新值与新修订号（乐观修订链完整）。
		const reread = await readSettings(project, volumeId, { workId })
		expect(reread.settings.autoFinalize).toBe(true)
		expect(reread.revision).toBe(saved.revision)
		// 陈旧修订号写回被拒（stale_revision）——读-改-写闭环的并发语义。
		let code: string | undefined
		try {
			await saveSettings(project, volumeId, {
				workId,
				revision: read.revision,
				settings: { ...read.settings, autoFinalize: false },
			})
		} catch (error) {
			code = (error as { code?: string }).code
		}
		expect(code).toBe('stale_revision')
	} finally {
		project.close()
	}
})
