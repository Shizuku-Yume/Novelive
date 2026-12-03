import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { projectDatabaseVersion } from '../../packages/creator/src/project/database'

let directory: string | undefined
afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
	directory = undefined
})

const spriteFrameIssue = '立绘主体缺失，或头部、侧面超出画布。'

async function createProject() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-error-kind-migration-'))
	const root = join(directory, 'project')
	const project = await Project.create(root, {
		formatVersion,
		seriesId: 'series',
		title: '迁移',
		volumeIds: [],
	})
	project.close()
	return root
}

// Writes a run row the way pre-release schedulers did: meta carries the task
// envelope but no errorKind, and the failure is only visible through
// error_type and the formatted error_message.
function insertLegacyRun(
	db: DatabaseSync,
	runId: string,
	errorType: string,
	errorMessage: string,
) {
	db.prepare(
		`INSERT INTO run (run_id, work_id, kind, ref, status, started_at, error_type, error_message, meta)
		VALUES (?, 'w1', 'image', 'asset', 'done', 1, ?, ?, ?)`,
	).run(
		runId,
		errorType,
		errorMessage,
		JSON.stringify({ taskId: `task-${runId}`, phase: 'queued' }),
	)
}

// Rolls the database back to the pre-errorKind generation: user_version 10
// and no errorKind in any run meta. Tables introduced by migrations after
// v10（v12 的 pending_action）在真实 v10 数据库里不存在——simulation 必须
// 把它们一起删掉，否则迁移重放会在已有表上 CREATE TABLE。
function downgrade(root: string) {
	const raw = new DatabaseSync(join(root, projectFiles.database))
	raw.exec('PRAGMA foreign_keys = OFF')
	raw.exec('DROP TABLE IF EXISTS pending_action')
	raw.exec(`PRAGMA user_version = 10`)
	raw.close()
}

function errorKindOf(project: Project, runId: string) {
	return project.database
		.prepare(
			`SELECT json_extract(meta, '$.errorKind') AS kind FROM run WHERE run_id = ?`,
		)
		.get(runId) as { kind: string }
}

test('opening a pre-errorKind database backfills framing and reasoning-limit repair kinds', async () => {
	const root = await createProject()
	{
		const raw = new DatabaseSync(join(root, projectFiles.database))
		raw
			.prepare(
				"INSERT INTO work (work_id, title, queue_pos, created_at) VALUES ('w1', '迁移', 1, 1)",
			)
			.run()
		// A framing-exhausted placeholder: generic error_type, plain issue sentence.
		insertLegacyRun(raw, 'framing', 'placeholder', spriteFrameIssue)
		// A reasoning-limit placeholder: generic error_type, [code]-prefixed message.
		insertLegacyRun(
			raw,
			'reasoning',
			'placeholder',
			'[reasoning_limit] 模型在推理阶段被截断',
		)
		// A base placeholder (dependency cascade sentinel): no repair kind.
		insertLegacyRun(raw, 'base', 'placeholder', '基准图没画成，差分改用占位图')
		// A plain placeholder failure without a recognizable kind: the generic
		// placeholder kind, matching what the current write path records.
		insertLegacyRun(raw, 'plain', 'placeholder', '生成服务返回了空图片')
		raw.close()
	}
	downgrade(root)

	using project = await Project.open(root)
	expect(errorKindOf(project, 'framing').kind).toBe('portrait_framing')
	expect(errorKindOf(project, 'reasoning').kind).toBe('reasoning_limit')
	expect(errorKindOf(project, 'base').kind).toBe('placeholder')
	expect(errorKindOf(project, 'plain').kind).toBe('placeholder')
	expect(
		project.database.prepare('PRAGMA user_version').get()?.user_version,
	).toBe(projectDatabaseVersion)
})

test('the migration classifies scheduler error types and [code] prefixes without a message match', async () => {
	const root = await createProject()
	{
		const raw = new DatabaseSync(join(root, projectFiles.database))
		raw
			.prepare(
				"INSERT INTO work (work_id, title, queue_pos, created_at) VALUES ('w1', '迁移', 1, 1)",
			)
			.run()
		// Chapter failures carry the failure kind as error_type directly.
		insertLegacyRun(raw, 'budget', 'budget_paused', '超出工程预算')
		insertLegacyRun(raw, 'moderation', 'moderation', '审核拒绝')
		// Transient/final kinds fall through to the [code] message prefix.
		insertLegacyRun(raw, 'network', 'final', '[network] 连接中断')
		insertLegacyRun(raw, 'context', 'transient', '[context_limit] 上下文过长')
		// No recognizable shape at all collapses to unknown.
		insertLegacyRun(raw, 'shapeless', 'final', ' plain failure without prefix')
		raw.close()
	}
	downgrade(root)

	using project = await Project.open(root)
	expect(errorKindOf(project, 'budget').kind).toBe('budget_paused')
	expect(errorKindOf(project, 'moderation').kind).toBe('moderation')
	expect(errorKindOf(project, 'network').kind).toBe('network')
	expect(errorKindOf(project, 'context').kind).toBe('context_limit')
	expect(errorKindOf(project, 'shapeless').kind).toBe('unknown')
})

test('runs already carrying a structured errorKind are left untouched', async () => {
	const root = await createProject()
	{
		const raw = new DatabaseSync(join(root, projectFiles.database))
		raw
			.prepare(
				"INSERT INTO work (work_id, title, queue_pos, created_at) VALUES ('w1', '迁移', 1, 1)",
			)
			.run()
		insertLegacyRun(raw, 'kept', 'placeholder', spriteFrameIssue)
		// A run written by the current scheduler already has errorKind; even
		// though its message matches the framing sentence, the recorded kind
		// wins (the placeholder path records the kind of the original failure).
		raw
			.prepare(
				`UPDATE run SET meta = json_set(meta, '$.errorKind', 'network') WHERE run_id = 'kept'`,
			)
			.run()
		raw.close()
	}
	downgrade(root)

	using project = await Project.open(root)
	expect(errorKindOf(project, 'kept').kind).toBe('network')
})

test('a freshly created database needs no migration and carries the current version', async () => {
	const root = await createProject()
	using project = await Project.open(root)
	expect(
		project.database.prepare('PRAGMA user_version').get()?.user_version,
	).toBe(projectDatabaseVersion)
})
