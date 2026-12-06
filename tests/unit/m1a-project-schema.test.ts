import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import { projectDatabaseVersion } from '../../packages/creator/src/project/database'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
import {
	chapterText,
	original,
	ref,
	scope,
	seed,
	series,
	work,
} from '../fixtures/project-schema/seed'

let directory: string
let root: string
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-project-schema-'))
	root = join(directory, 'project')
})
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

test('closes and reopens versioned documents, source bytes and queued tasks from disk', async () => {
	await seed(root)
	using project = await Project.open(root)
	expect(await project.read(projectFiles.series)).toEqual(series)
	expect(await project.read(projectFiles.volume('v1'))).toMatchObject({
		workIds: [ref.workId],
	})
	expect(await project.read(projectFiles.work('v1', ref.workId))).toEqual(work)
	expect(
		(await project.read(projectFiles.work('v1', ref.workId))).settings
			.confirmFirstChapter,
	).toBe(true)
	expect(await project.read(projectFiles.chapter(ref))).toMatchObject({
		paragraphIds: ['p0001', 'p0002'],
	})
	expect(await project.readFile(projectFiles.original('txt'))).toEqual(original)
	expect(await readFile(join(root, 'source/chapters/ch1.txt'), 'utf8')).toBe(
		chapterText,
	)
	expect(await project.readFile(projectFiles.chapterNotes('ch1'))).toEqual(
		Buffer.from('合成附注\n'),
	)
	expect(
		(await project.read(projectFiles.character(scope, 'traveler'))).entries.map(
			(entry) => entry.status,
		),
	).toEqual(['confirmed', 'candidate'])
	expect(await project.read(projectFiles.glossary(scope))).toMatchObject({
		entries: [{ written: '木门' }],
	})
	expect(await project.read(projectFiles.assetRegistry(scope))).toMatchObject({
		entries: [{ id: 'room/day' }],
	})
	expect(project.tasks.list(ref.workId)).toEqual([
		{
			taskId: 'preview-ch1',
			workId: ref.workId,
			kind: 'preview',
			refId: 'ch1',
			status: 'queued',
			phase: 'queued',
			priority: 0,
			seq: 1,
			createdAt: 2,
		},
	])
})

test('persists all six SQLite categories with foreign keys, version and WAL', async () => {
	await seed(root)
	{
		using project = await Project.open(root)
		const db = project.database
		expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
		expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1)
		expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
			projectDatabaseVersion,
		)
		db.prepare(
			"INSERT INTO run (run_id, work_id, kind, ref, status, started_at) VALUES ('run1', ?, 'preview', 'ch1', 'done', 1)",
		).run(ref.workId)
		db.exec(
			"INSERT INTO run_step (step_id, run_id, seq, operation_name, role, status, started_at) VALUES ('step1','run1',1,'chat','整理','completed',1)",
		)
		db.prepare(
			"INSERT INTO usage (usage_id, work_id, step_id, at, slot, model, usage_input) VALUES ('u1', ?, 'step1', 1, 'fast', 'offline-fixture', 12)",
		).run(ref.workId)
		db.prepare(
			"INSERT INTO session (session_id, work_id, role, created_at, updated_at) VALUES ('s1', ?, '主控', 1, 2)",
		).run(ref.workId)
		const entry = db.prepare(
			"INSERT INTO session_entry (session_id, entry_id, parent_id, kind, at, content) VALUES ('s1', ?, ?, ?, 1, '{}')",
		)
		entry.run('init', null, 'session_init')
		entry.run('child', 'init', 'system')
		expect(() => entry.run('orphan', 'missing', 'system')).toThrow(
			/FOREIGN KEY/,
		)
		db.prepare(
			"INSERT INTO proposal (proposal_id, work_id, session_id, kind, prompt, payload, status, feedback, created_at) VALUES ('p1', ?, 's1', 'rule', '新增规则', '{}', 'rejected', '保留旧规则', 1)",
		).run(ref.workId)
		db.prepare(
			"INSERT INTO history (history_id, work_id, at, origin, kind, previous, next) VALUES ('h1', ?, 1, 'creator', 'edit', ?, ?)",
		).run(ref.workId, '"旧句"', '"新句"')
		db.exec("UPDATE task SET status = 'done', phase = 'done', run_id = 'run1'")
	}
	using project = await Project.open(root)
	const db = project.database
	expect(project.tasks.list(ref.workId)[0]?.status).toBe('done')
	expect(db.prepare('SELECT usage_input FROM usage').get()?.usage_input).toBe(
		12,
	)
	expect(
		db
			.prepare("SELECT parent_id FROM session_entry WHERE entry_id = 'child'")
			.get()?.parent_id,
	).toBe('init')
	expect(db.prepare('SELECT feedback FROM proposal').get()?.feedback).toBe(
		'保留旧规则',
	)
	expect(db.prepare('SELECT next FROM history').get()?.next).toBe('"新句"')
	expect(
		db
			.prepare('SELECT operation_name FROM run_step JOIN run USING (run_id)')
			.get()?.operation_name,
	).toBe('chat')
	expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

test('allows open JSON fields but rejects incompatible versions and protects existing data', async () => {
	await seed(root)
	using project = await Project.open(root)
	const file = projectFiles.work('v1', ref.workId)
	const futureWork = { ...work, futureField: true }
	await project.write(file, futureWork)
	expect(await project.read(file)).toMatchObject({ futureField: true })
	await expect(
		project.write(file, { ...work, minReaderVersion: 2 }),
	).rejects.toMatchObject({ code: 'unsupported_reader' })
	expect(await project.read(file)).toMatchObject({ minReaderVersion: 1 })
	await expect(
		project.write(projectFiles.chapter(ref), {
			formatVersion,
			title: '坏段落',
			chapterId: 'ch1',
			paragraphIds: ['p0000'],
			sceneIds: [],
			cg: [],
		}),
	).rejects.toMatchObject({ code: 'invalid_document' })
	await writeFile(
		join(root, 'series.json'),
		JSON.stringify({ ...series, formatVersion: 2 }),
	)
	await expect(Project.open(root)).rejects.toMatchObject({
		code: 'unsupported_format',
	})
	await writeFile(join(root, 'series.json'), '{')
	await expect(Project.open(root)).rejects.toMatchObject({
		code: 'invalid_document',
	})
})

test('round-trips CSS and the per-character switch for each custom mark', async () => {
	await seed(root)
	const file = projectFiles.work(ref.volumeId, ref.workId)
	const customMarks = {
		wave: { css: 'animation: wave 1s infinite', perChar: true },
		accent: { css: 'font-weight: bold', perChar: false },
	}
	{
		using project = await Project.open(root)
		await project.write(file, {
			...work,
			settings: { ...work.settings, customMarks },
		})
	}
	using project = await Project.open(root)
	expect((await project.read(file)).settings.customMarks).toEqual(customMarks)
})

test('replaying the chain from a rolled-back user_version survives the drift guards', async () => {
	// 回退重放（pre-release 漂移窗口的既有模式，v13–v18 的守卫都服务它）：
	// 库对象本身是当前版本全新建的——列、表、索引一个不缺——只有
	// user_version 被回退到 4。重放链逐句按对象存在性跳过加性对象
	// （列、表、索引），重建序列（v5 asset 等）在产物已是当前形状时
	// 整段跳过；v5 重建的搬运本身用显式列清单（通配会把 v18 的
	// depicts 变成第 9 列塞进 8 列新表）。最终 user_version 回到
	// projectDatabaseVersion，库内容完好。
	await seed(root)
	{
		using db = new DatabaseSync(join(root, projectFiles.database))
		db.exec('PRAGMA user_version = 4')
	}
	using project = await Project.open(root)
	const db = project.database
	expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
		projectDatabaseVersion,
	)
	// asset 表保持建库时的当前形状：depicts 列在（建库自带，重放未动它）。
	// 种子数据完好——重放没有毁任何行。
	expect(
		db
			.prepare("SELECT name FROM pragma_table_info('asset')")
			.all()
			.map((row) => String(Object.values(row)[0])),
	).toContain('depicts')
	expect(project.tasks.list(ref.workId)).toHaveLength(1)
})

test('migrating a genuine pre-v5 database rebuilds asset so needs_attention is accepted', async () => {
	// 真实 pre-v5 库（不是回退库）：按 v1 时代的基座 schema 建库、应用
	// v2–v4 迁移、user_version 停在 4。关键形状：asset 表带旧 CHECK
	// （没有 needs_attention），且 asset_pending 索引已经存在——v1
	// 基座 schema 就建了它（v5 重建序列末尾的 CREATE INDEX 只是补回
	// DROP 连带删掉的同名索引）。漂移守卫若以索引存在性为锚会把这种
	// 库误判成已重放而跳过重建；正确的锚是 asset 表 sql 里的
	// needs_attention CHECK 文本。schema 文本逐句取自 git 历史
	// （commit 9687b7bc 的 database.ts），task 枚举值与当前一致。
	await seed(root)
	const dbPath = join(root, projectFiles.database)
	await rm(dbPath)
	await rm(`${dbPath}-wal`, { force: true })
	await rm(`${dbPath}-shm`, { force: true })
	const usageColumns = `
		usage_input INTEGER, usage_output INTEGER,
		usage_cache_read INTEGER, usage_cache_write INTEGER, usage_reasoning INTEGER,
		image_count INTEGER,
		cost_usd REAL, cost_priced INTEGER NOT NULL DEFAULT 0 CHECK (cost_priced IN (0, 1))`
	{
		using db = new DatabaseSync(dbPath)
		db.exec(`
	CREATE TABLE work (
		work_id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		queue_pos INTEGER NOT NULL,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','active','awaiting_confirm','paused','done')),
		pause_reason TEXT,
		awaiting_task TEXT,
		settings_rev INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE UNIQUE INDEX work_one_active ON work(status) WHERE status = 'active';
	CREATE TABLE run (
		run_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		kind TEXT NOT NULL CHECK (kind IN ('chapter','image','preview','synthesis','review','staging','redo','resynthesize','chat','chat-side','eval')),
		ref TEXT,
		status TEXT NOT NULL CHECK (status IN ('running','done','needs_attention','cancelled','interrupted')),
		owner_pid INTEGER, suspended_at INTEGER,
		resume_attempts INTEGER NOT NULL DEFAULT 0,
		started_at INTEGER NOT NULL, ended_at INTEGER,
		${usageColumns},
		error_type TEXT, error_message TEXT,
		meta TEXT CHECK (json_valid(meta))
	) STRICT;
	CREATE TABLE task (
		task_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		kind TEXT NOT NULL CHECK (kind IN ('preview','synthesize','chapter','image','redo_chapter','resynthesize')),
		ref_id TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','needs_attention','cancelled','interrupted','blocked')),
		phase TEXT NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','write','review','stage','await_draw','done')),
		priority INTEGER NOT NULL DEFAULT 0,
		seq INTEGER NOT NULL UNIQUE,
		attempts INTEGER NOT NULL DEFAULT 0,
		desensitized INTEGER NOT NULL DEFAULT 0,
		error_type TEXT, input_hash TEXT, settings_rev INTEGER,
		run_id TEXT REFERENCES run(run_id),
		starts INTEGER NOT NULL DEFAULT 0,
		done_once INTEGER NOT NULL DEFAULT 0 CHECK (done_once IN (0, 1)),
		created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER
	) STRICT;
	CREATE INDEX task_pick ON task(work_id, status, priority DESC, seq);
	CREATE UNIQUE INDEX task_image_once ON task(work_id, ref_id) WHERE kind = 'image';
	CREATE TABLE task_dep (
		task_id TEXT NOT NULL REFERENCES task(task_id),
		depends_on TEXT NOT NULL REFERENCES task(task_id),
		soft INTEGER NOT NULL DEFAULT 0 CHECK (soft IN (0, 1)),
		PRIMARY KEY (task_id, depends_on),
		CHECK (task_id <> depends_on)
	) STRICT;
	CREATE TABLE asset (
		work_id TEXT NOT NULL REFERENCES work(work_id),
		asset_key TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('base','variant','cg')),
		base_key TEXT,
		status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','drawing','drawn','stale','placeholder','failed')),
		draw_count INTEGER NOT NULL DEFAULT 0,
		version INTEGER NOT NULL DEFAULT 0,
		chapter_id TEXT,
		PRIMARY KEY (work_id, asset_key)
	) STRICT;
	CREATE INDEX asset_pending ON asset(work_id, status);
	CREATE TABLE chapter (
		work_id TEXT NOT NULL REFERENCES work(work_id),
		chapter_id TEXT NOT NULL,
		ord INTEGER NOT NULL, volume_ord INTEGER NOT NULL DEFAULT 0,
		user_state TEXT NOT NULL DEFAULT 'waiting' CHECK (user_state IN ('waiting','producing','published')),
		flagged INTEGER NOT NULL DEFAULT 0,
		prioritized INTEGER NOT NULL DEFAULT 0,
		placeholder INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (work_id, chapter_id)
	) STRICT;
	CREATE TABLE run_step (
		step_id TEXT PRIMARY KEY,
		run_id TEXT NOT NULL REFERENCES run(run_id),
		seq INTEGER NOT NULL,
		operation_name TEXT NOT NULL CHECK (operation_name IN ('chat','execute_tool','generate_content')),
		role TEXT NOT NULL,
		purpose TEXT, provider_name TEXT, request_model TEXT, response_model TEXT, response_id TEXT,
		finish_reasons TEXT CHECK (json_valid(finish_reasons)),
		${usageColumns},
		ttfc_ms INTEGER, duration_ms INTEGER, retries INTEGER NOT NULL DEFAULT 0,
		tool_name TEXT, tool_call_id TEXT,
		status TEXT NOT NULL CHECK (status IN ('completed','failed','cancelled')),
		error_type TEXT, error_message TEXT,
		content_ref TEXT, prompt_version TEXT,
		started_at INTEGER NOT NULL, ended_at INTEGER,
		UNIQUE(run_id, seq)
	) STRICT;
	CREATE INDEX run_step_tool ON run_step(run_id, tool_name);
	CREATE TABLE usage (
		usage_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		step_id TEXT UNIQUE REFERENCES run_step(step_id),
		at INTEGER NOT NULL,
		slot TEXT NOT NULL CHECK (slot IN ('fast','main','writing','visual','image')),
		role TEXT, purpose TEXT,
		provider_name TEXT, model TEXT NOT NULL,
		${usageColumns}
	) STRICT;
	CREATE INDEX usage_work_date ON usage(work_id, at);
	CREATE TABLE session (
		session_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		parent_session_id TEXT REFERENCES session(session_id),
		role TEXT NOT NULL,
		title TEXT,
		created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
	) STRICT;
	CREATE TABLE session_entry (
		session_id TEXT NOT NULL REFERENCES session(session_id),
		entry_id TEXT NOT NULL,
		parent_id TEXT,
		kind TEXT NOT NULL CHECK (kind IN ('session_init','message','system','idle','compaction','branch_summary','custom','model_usage')),
		at INTEGER NOT NULL,
		content TEXT CHECK (json_valid(content)),
		content_ref TEXT,
		PRIMARY KEY (session_id, entry_id),
		FOREIGN KEY (session_id, parent_id) REFERENCES session_entry(session_id, entry_id),
		CHECK (parent_id IS NULL OR parent_id <> entry_id)
	) STRICT;
	CREATE INDEX session_entry_parent ON session_entry(session_id, parent_id);
	CREATE TABLE proposal (
		proposal_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		session_id TEXT REFERENCES session(session_id),
		tool_call_id TEXT,
		kind TEXT NOT NULL,
		prompt TEXT NOT NULL,
		payload TEXT NOT NULL CHECK (json_valid(payload)),
		status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
		feedback TEXT,
		created_at INTEGER NOT NULL, resolved_at INTEGER
	) STRICT;
	CREATE INDEX proposal_work_status ON proposal(work_id, status);
	CREATE TABLE history (
		history_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		at INTEGER NOT NULL,
		origin TEXT NOT NULL,
		kind TEXT NOT NULL,
		chapter_id TEXT, scene_id TEXT, line_id TEXT,
		asset_id TEXT,
		previous TEXT CHECK (json_valid(previous)),
		next TEXT CHECK (json_valid(next))
	) STRICT;
	CREATE INDEX history_work_date ON history(work_id, at);
	`)
		// v2–v4 迁移语句（与迁移链同文）：fts5 虚表、agent_run/agent_event、
		// file_write_intent（v4 时代的形状：content TEXT、没有 owner_only）。
		db.exec(`CREATE VIRTUAL TABLE source_paragraph USING fts5(
			text,
			work_id UNINDEXED,
			chapter_id UNINDEXED,
			paragraph_id UNINDEXED,
			tokenize = 'trigram'
		)`)
		db.exec(`CREATE TABLE agent_run (
			run_id TEXT PRIMARY KEY,
			parent_run_id TEXT,
			work_id TEXT NOT NULL,
			stage TEXT NOT NULL,
			scope_key TEXT NOT NULL,
			chapter_id TEXT,
			scene_id TEXT,
			asset_id TEXT,
			prompt_id TEXT NOT NULL,
			prompt_version INTEGER NOT NULL,
			role TEXT NOT NULL,
			model TEXT NOT NULL,
			api TEXT NOT NULL,
			input_hash TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('running','ok','partial','escalated','interrupted')),
			result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
			unresolved_json TEXT CHECK (unresolved_json IS NULL OR json_valid(unresolved_json)),
			usage_json TEXT CHECK (usage_json IS NULL OR json_valid(usage_json)),
			reason TEXT,
			started_at INTEGER NOT NULL,
			ended_at INTEGER
		) STRICT`)
		db.exec(
			'CREATE INDEX agent_run_scope ON agent_run(work_id, scope_key, input_hash, status)',
		)
		db.exec(`CREATE TABLE agent_event (
			run_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			payload_json TEXT CHECK (json_valid(payload_json)),
			at INTEGER NOT NULL,
			PRIMARY KEY (run_id, seq)
		) STRICT`)
		db.exec(`CREATE TABLE file_write_intent (
			intent_id TEXT PRIMARY KEY,
			path TEXT NOT NULL,
			content TEXT NOT NULL,
			created_at INTEGER NOT NULL
		) STRICT`)
		db.exec(
			`INSERT INTO work (work_id, title, queue_pos, created_at) VALUES ('${ref.workId}', '纸上世界', 1, 1)`,
		)
		db.exec(
			`INSERT INTO asset (work_id, asset_key, kind, status) VALUES ('${ref.workId}', 'room/day', 'base', 'drawn')`,
		)
		db.exec('PRAGMA user_version = 4')
		// 迁移前：旧 CHECK 拒绝 needs_attention（这是 bug 的静息态——
		// 若重建被跳过，这个拒绝会永远持续）。
		expect(() =>
			db.exec(
				`INSERT INTO asset (work_id, asset_key, kind, status) VALUES ('${ref.workId}', 'other', 'base', 'needs_attention')`,
			),
		).toThrow(/CHECK/)
	}
	using project = await Project.open(root)
	const db = project.database
	expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
		projectDatabaseVersion,
	)
	// 重建真的跑了：新 CHECK 接受 needs_attention，旧行搬过来了。
	db.prepare(
		`INSERT INTO asset (work_id, asset_key, kind, status) VALUES (?, 'flagged', 'base', 'needs_attention')`,
	).run(ref.workId)
	expect(
		db
			.prepare(
				`SELECT status FROM asset WHERE asset_key = 'room/day' AND work_id = ?`,
			)
			.get(ref.workId)?.status,
	).toBe('drawn')
	expect(
		db
			.prepare(
				`SELECT status FROM asset WHERE asset_key = 'flagged' AND work_id = ?`,
			)
			.get(ref.workId)?.status,
	).toBe('needs_attention')
	// asset_pending 索引在重建后依旧存在（重建序列末尾补建）。
	expect(
		db
			.prepare(
				"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'asset_pending'",
			)
			.get(),
	).toBeDefined()
})

test('does not create missing databases while reopening and rejects unknown database versions', async () => {
	await seed(root)
	await rm(join(root, projectFiles.database))
	await expect(Project.open(root)).rejects.toMatchObject({ code: 'ENOENT' })
	await expect(
		readFile(join(root, projectFiles.database)),
	).rejects.toMatchObject({ code: 'ENOENT' })
	{
		using db = new DatabaseSync(join(root, projectFiles.database))
		db.exec('PRAGMA user_version = 99')
	}
	await expect(Project.open(root)).rejects.toMatchObject({
		code: 'unsupported_database',
	})
})

test.each(['SQLite initialization', 'first save'])(
	'removes the new directory if %s fails and allows retry',
	async (step) => {
		const failure = new Error(step)
		const mock =
			step === 'SQLite initialization'
				? vi
						.spyOn(DatabaseSync.prototype, 'exec')
						.mockImplementationOnce(() => {
							throw failure
						})
				: vi.spyOn(Project.prototype, 'write').mockRejectedValueOnce(failure)
		try {
			await expect(Project.create(root, series)).rejects.toBe(failure)
			await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
		} finally {
			mock.mockRestore()
		}
		using project = await Project.create(root, series)
		expect(await project.read(projectFiles.series)).toEqual(series)
	},
)

test('never removes an existing directory or its contents when create fails', async () => {
	await mkdir(root)
	const existing = join(root, 'existing.txt')
	await writeFile(existing, 'keep')
	await expect(Project.create(root, series)).rejects.toMatchObject({
		code: 'EEXIST',
	})
	expect(await readFile(existing, 'utf8')).toBe('keep')
})

test('uses distinct digest and skeleton paths and rejects nonlocal project paths', async () => {
	using project = await Project.create(root, series)
	const digest = {
		formatVersion: formatVersion as 1,
		volumeId: 'v1',
		summary: '主要事件',
	}
	const skeleton = {
		formatVersion: formatVersion as 1,
		volumeId: 'v1',
		overview: '故事推进',
		chapters: [{ chapterId: 'ch1', progress: '进屋' }],
	}
	await project.write(projectFiles.digest('v1'), digest)
	await project.write(projectFiles.skeleton('v1'), skeleton)
	expect(await project.read(projectFiles.digest('v1'))).toEqual(digest)
	expect(await project.read(projectFiles.skeleton('v1'))).toEqual(skeleton)
	expect(() => projectFiles.preview('../outside')).toThrow(/identifier/)
	await expect(project.writeFile('../outside', 'no')).rejects.toThrow(
		/project path/,
	)
})
