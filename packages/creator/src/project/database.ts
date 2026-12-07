import { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import {
	type NewProjectTask,
	type ProjectTask,
	type ProjectWork,
	projectTaskSchema,
	taskKinds,
	taskPhases,
	taskStatuses,
} from '../contract/project'
import { ProjectError } from './error'

export const projectDatabaseVersion = 19

const checkpointTables = (stages: string) =>
	[
		`CREATE TABLE production_checkpoint (
		task_id TEXT NOT NULL REFERENCES task(task_id) ON DELETE CASCADE,
		run_id TEXT NOT NULL REFERENCES run(run_id),
		stage TEXT NOT NULL CHECK (stage IN (${stages})),
		input_revision TEXT NOT NULL,
		manifest TEXT NOT NULL CHECK (json_valid(manifest)),
		outcome TEXT NOT NULL CHECK (json_valid(outcome)),
		status TEXT NOT NULL CHECK (status IN ('pending','committed')),
		started_at INTEGER NOT NULL,
		PRIMARY KEY (task_id, run_id, stage)
	) STRICT`,
		`CREATE TABLE production_checkpoint_file (
		task_id TEXT NOT NULL,
		run_id TEXT NOT NULL,
		stage TEXT NOT NULL,
		path TEXT NOT NULL,
		previous BLOB,
		content BLOB,
		PRIMARY KEY (task_id, run_id, stage, path),
		FOREIGN KEY (task_id, run_id, stage) REFERENCES production_checkpoint(task_id, run_id, stage) ON DELETE CASCADE
	) STRICT`,
	] as const
const productionCheckpointSchema = checkpointTables(
	"'write','review','pick','stage'",
)

const sqlLiterals = (values: readonly string[]) =>
	values.map((value) => `'${value}'`).join(',')
const usageColumns = `
		usage_input INTEGER, usage_output INTEGER,
		usage_cache_read INTEGER, usage_cache_write INTEGER, usage_reasoning INTEGER,
		image_count INTEGER,
		cost_usd REAL, cost_priced INTEGER NOT NULL DEFAULT 0 CHECK (cost_priced IN (0, 1))`
const resynthesisJobs = `CREATE TABLE resynthesis_job (
	proposal_id TEXT PRIMARY KEY REFERENCES proposal(proposal_id),
	work_id TEXT NOT NULL REFERENCES work(work_id),
	volume_id TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done', 'failed'))
) STRICT`

// 视觉设定工作台的持久状态（规格「工作台状态」）：每张卡的草稿/定稿、
// 候选版本历史与修改意见。候选图片文件本体在工程目录 candidates/ 下，
// 数据库只记路径与版本关系；恢复旧版不删历史、不回写版本号。
const visualWorkbenchTables = [
	`CREATE TABLE visual_card (
		work_id TEXT NOT NULL REFERENCES work(work_id),
		card_id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('style','character')),
		status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','final')),
		first_chapter INTEGER NOT NULL DEFAULT 0 CHECK (first_chapter IN (0, 1)),
		finalized_at INTEGER,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, card_id)
	) STRICT`,
	`CREATE TABLE visual_candidate (
		work_id TEXT NOT NULL,
		card_id TEXT NOT NULL,
		costume_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		candidate_index INTEGER NOT NULL,
		cache_path TEXT NOT NULL,
		source TEXT NOT NULL CHECK (source IN ('batch','redraw','epub','upload','reference')),
		note TEXT,
		base_version INTEGER,
		base_candidate_index INTEGER,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, card_id, costume_id, version, candidate_index),
		FOREIGN KEY (work_id, card_id) REFERENCES visual_card(work_id, card_id) ON DELETE CASCADE
	) STRICT`,
	`CREATE INDEX visual_candidate_card ON visual_candidate(work_id, card_id, costume_id, version)`,
	`CREATE TABLE visual_note (
		work_id TEXT NOT NULL,
		card_id TEXT NOT NULL,
		costume_id TEXT NOT NULL DEFAULT '',
		note_id TEXT NOT NULL,
		note TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, note_id),
		FOREIGN KEY (work_id, card_id) REFERENCES visual_card(work_id, card_id) ON DELETE CASCADE
	) STRICT`,
	`CREATE INDEX visual_note_card ON visual_note(work_id, card_id)`,
	// 每组（卡 + 造型）当前生效的候选指针：定稿/恢复旧版时更新；
	// 没有行表示该组还没有安装过任何候选。
	`CREATE TABLE visual_current (
		work_id TEXT NOT NULL,
		card_id TEXT NOT NULL,
		costume_id TEXT NOT NULL,
		version INTEGER NOT NULL,
		candidate_index INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, card_id, costume_id),
		FOREIGN KEY (work_id, card_id) REFERENCES visual_card(work_id, card_id) ON DELETE CASCADE
	) STRICT`,
] as const

// 造型组永久性失败后的「已放弃自动重试」标记（visual-direction 任务 18）：
// 模型不支持或内容审核拒绝导致整组零产出时落库，记录失败原因、失败张数与
// 当时的图片模型标识；重开工程与恢复探针不再自动出图，直到创作者换模型或
// 手动重画成功才清掉。
const visualGroupFailureTable = `CREATE TABLE visual_group_failure (
		work_id TEXT NOT NULL,
		card_id TEXT NOT NULL,
		costume_id TEXT NOT NULL,
		reason TEXT NOT NULL CHECK (reason IN ('unsupported','content_policy')),
		message TEXT NOT NULL,
		failed_count INTEGER NOT NULL CHECK (failed_count >= 1),
		model_key TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, card_id, costume_id),
		FOREIGN KEY (work_id, card_id) REFERENCES visual_card(work_id, card_id) ON DELETE CASCADE
	) STRICT`

const schema = `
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
		kind TEXT NOT NULL CHECK (kind IN (${sqlLiterals(taskKinds)})),
		ref_id TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (${sqlLiterals(taskStatuses)})),
		phase TEXT NOT NULL DEFAULT 'queued' CHECK (phase IN (${sqlLiterals(taskPhases)})),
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
		status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','drawing','drawn','stale','placeholder','failed','needs_attention')),
		draw_count INTEGER NOT NULL DEFAULT 0,
		version INTEGER NOT NULL DEFAULT 0,
		chapter_id TEXT,
		depicts TEXT,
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
		provider_name TEXT, connection TEXT, model TEXT NOT NULL,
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
		kind TEXT NOT NULL CHECK (kind IN ('session_init','message','system','idle','compaction','custom','model_usage')),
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
	CREATE TABLE pending_action (
		pending_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id),
		kind TEXT NOT NULL CHECK (kind IN ('rewrite','candidates')),
		chapter_id TEXT, scene_id TEXT, asset_id TEXT,
		instruction TEXT,
		payload TEXT NOT NULL CHECK (json_valid(payload)),
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX pending_action_work ON pending_action(work_id, kind);
	CREATE VIRTUAL TABLE source_paragraph USING fts5(
		text,
		work_id UNINDEXED,
		chapter_id UNINDEXED,
		paragraph_id UNINDEXED,
		tokenize = 'trigram'
	);
	CREATE TABLE agent_run (
		run_id TEXT PRIMARY KEY,
		parent_run_id TEXT,
		workflow_id TEXT,
		reused_from_run_id TEXT,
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
	) STRICT;
	CREATE INDEX agent_run_scope ON agent_run(work_id, scope_key, input_hash, status);
	CREATE INDEX agent_run_workflow ON agent_run(work_id, workflow_id);
	CREATE TABLE agent_event (
		run_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		kind TEXT NOT NULL,
		payload_json TEXT CHECK (json_valid(payload_json)),
		at INTEGER NOT NULL,
		PRIMARY KEY (run_id, seq)
	) STRICT;
	CREATE TABLE file_write_intent (
		intent_id TEXT PRIMARY KEY,
		path TEXT NOT NULL,
		content ANY NOT NULL,
		created_at INTEGER NOT NULL,
		owner_only INTEGER NOT NULL DEFAULT 0
	) STRICT;
	CREATE TABLE preparation_state (
		work_id TEXT PRIMARY KEY,
		status TEXT NOT NULL,
		stop_reason TEXT,
		failed_stage TEXT,
		error_code TEXT, error_message TEXT,
		blocked_kind TEXT, blocked_work_id TEXT, blocked_volume_id TEXT, blocked_label TEXT,
		updated_at INTEGER NOT NULL,
		stages TEXT CHECK (stages IS NULL OR json_valid(stages))
	) STRICT;
	CREATE TABLE trace_image (
		work_id TEXT NOT NULL,
		scope_key TEXT NOT NULL,
		asset_id TEXT,
		round INTEGER NOT NULL,
		idx INTEGER NOT NULL,
		cache_path TEXT NOT NULL,
		at INTEGER NOT NULL,
		PRIMARY KEY (work_id, scope_key)
	) STRICT;
	CREATE INDEX trace_image_work_asset ON trace_image(work_id, asset_id, at);
	${resynthesisJobs};
	${productionCheckpointSchema.join(';\n')};
	${visualWorkbenchTables.join(';\n')};
	${visualGroupFailureTable};
`

// The exact framing-exhausted issue sentence the art review writes as the
// placeholder outcome; duplicated here because the migration must remain
// correct even if the pipeline copy changes — old rows carry this verbatim.
const spriteFrameIssueSql = '立绘主体缺失，或头部、侧面超出画布。'

type Migration = { version: number; statements: readonly string[] }
// Additive schema migrations applied in order to existing project databases.
// Version 1 is the baseline; fresh databases are created with the full
// `schema` (which already contains every table), so migrations only run for
// databases written before a table existed. Each entry raises user_version
// to `migration.version`.
const migrations: readonly Migration[] = [
	{
		version: 2,
		statements: [
			`CREATE VIRTUAL TABLE source_paragraph USING fts5(
				text,
				work_id UNINDEXED,
				chapter_id UNINDEXED,
				paragraph_id UNINDEXED,
				tokenize = 'trigram'
			)`,
		],
	},
	{
		version: 3,
		statements: [
			`CREATE TABLE agent_run (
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
			) STRICT`,
			`CREATE INDEX agent_run_scope ON agent_run(work_id, scope_key, input_hash, status)`,
			`CREATE TABLE agent_event (
				run_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				kind TEXT NOT NULL,
				payload_json TEXT CHECK (json_valid(payload_json)),
				at INTEGER NOT NULL,
				PRIMARY KEY (run_id, seq)
			) STRICT`,
		],
	},
	{
		version: 4,
		statements: [
			`CREATE TABLE file_write_intent (
				intent_id TEXT PRIMARY KEY,
				path TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			) STRICT`,
		],
	},
	{
		version: 5,
		statements: [
			// Rebuild `asset` so its status CHECK accepts 'needs_attention' (SQLite
			// cannot alter a CHECK constraint in place).
			`CREATE TABLE asset_v5 (
				work_id TEXT NOT NULL REFERENCES work(work_id),
				asset_key TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('base','variant','cg')),
				base_key TEXT,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','drawing','drawn','stale','placeholder','failed','needs_attention')),
				draw_count INTEGER NOT NULL DEFAULT 0,
				version INTEGER NOT NULL DEFAULT 0,
				chapter_id TEXT,
				PRIMARY KEY (work_id, asset_key)
			) STRICT`,
			// 显式列清单（不用 SELECT *）：v18 加的 depicts 列在回退重放的库上
			// 已经存在，通配会把 9 列值塞进 8 列的新表——重建只搬运 v5 时代
			// 已知的列，depicts 既然不在 v5 的 schema 里，重放者本就丢失了
			// 版本链，列值随 DROP 一起舍弃（与任何回退重放的语义一致）。
			`INSERT INTO asset_v5 (work_id, asset_key, kind, base_key, status, draw_count, version, chapter_id)
				SELECT work_id, asset_key, kind, base_key, status, draw_count, version, chapter_id FROM asset`,
			`DROP TABLE asset`,
			`ALTER TABLE asset_v5 RENAME TO asset`,
			`CREATE INDEX asset_pending ON asset(work_id, status)`,
		],
	},

	{
		version: 6,
		statements: [
			'ALTER TABLE agent_run ADD COLUMN workflow_id TEXT',
			'ALTER TABLE agent_run ADD COLUMN reused_from_run_id TEXT',
			'CREATE INDEX agent_run_workflow ON agent_run(work_id, workflow_id)',
		],
	},
	{ version: 7, statements: checkpointTables("'write','review','pick'") },
	{
		version: 8,
		statements: [
			'ALTER TABLE production_checkpoint RENAME TO production_checkpoint_v7',
			'ALTER TABLE production_checkpoint_file RENAME TO production_checkpoint_file_v7',
			...productionCheckpointSchema,
			'INSERT INTO production_checkpoint (task_id, run_id, stage, input_revision, manifest, outcome, status, started_at) SELECT task_id, run_id, stage, input_revision, manifest, outcome, status, started_at FROM production_checkpoint_v7',
			'INSERT INTO production_checkpoint_file (task_id, run_id, stage, path, previous, content) SELECT task_id, run_id, stage, path, previous, content FROM production_checkpoint_file_v7',
			'DROP TABLE production_checkpoint_file_v7',
			'DROP TABLE production_checkpoint_v7',
		],
	},
	{
		version: 9,
		statements: [
			'ALTER TABLE file_write_intent RENAME TO file_write_intent_v8',
			`CREATE TABLE file_write_intent (
				intent_id TEXT PRIMARY KEY,
				path TEXT NOT NULL,
				content ANY NOT NULL,
				created_at INTEGER NOT NULL,
				owner_only INTEGER NOT NULL DEFAULT 0
			) STRICT`,
			`INSERT INTO file_write_intent (rowid, intent_id, path, content, created_at)
				SELECT rowid, intent_id, path, content, created_at FROM file_write_intent_v8`,
			'DROP TABLE file_write_intent_v8',
			resynthesisJobs,
		],
	},
	{
		version: 10,
		statements: [
			'ALTER TABLE production_checkpoint_file RENAME TO production_checkpoint_file_v9',
			productionCheckpointSchema[1],
			'INSERT INTO production_checkpoint_file (task_id, run_id, stage, path, previous, content) SELECT task_id, run_id, stage, path, previous, content FROM production_checkpoint_file_v9',
			'DROP TABLE production_checkpoint_file_v9',
		],
	},
	{
		// Backfill the structured `meta.errorKind` on runs written before the
		// scheduler recorded it (pre-release databases). Those rows only carry
		// the scheduler error type and the formatted message; the migration
		// applies the same classification the runtime read-path once applied,
		// once at open, so the runtime reads structured meta only. Precedence
		// follows the old repair sniffing, which keyed on the message alone:
		// the sprite-frame framing sentence outranks everything because a
		// framing-exhausted placeholder run was persisted with error_type
		// 'placeholder' and the plain issue sentence; the `[reasoning_limit] `
		// prefix outranks only the generic 'placeholder' error type (a
		// reasoning-limit message never reaches non-placeholder rows, whose
		// error type is already the authoritative classification); everything
		// else falls through the error type, then any remaining `[code] `
		// message prefix.
		version: 11,
		statements: [
			`UPDATE run SET meta = json_set(COALESCE(meta, '{}'), '$.errorKind',
				CASE
					WHEN error_message = '${spriteFrameIssueSql}' THEN 'portrait_framing'
					WHEN error_type IN ('budget_paused','portrait_framing','matting_unavailable','reasoning_limit','moderation')
						THEN error_type
					WHEN error_message LIKE '[reasoning_limit] %' THEN 'reasoning_limit'
					WHEN error_type = 'placeholder' THEN 'placeholder'
					WHEN substr(error_message, 1, 1) = '[' THEN
						CASE substr(error_message, 2, instr(substr(error_message, 2), ']') - 1)
							WHEN 'network' THEN 'network'
							WHEN 'auth' THEN 'auth'
							WHEN 'not_found' THEN 'not_found'
							WHEN 'moderation' THEN 'moderation'
							WHEN 'invalid_config' THEN 'invalid_config'
							WHEN 'vision_unsupported' THEN 'vision_unsupported'
							WHEN 'reasoning_limit' THEN 'reasoning_limit'
							WHEN 'context_limit' THEN 'context_limit'
							WHEN 'timed_out' THEN 'timed_out'
							WHEN 'cancelled' THEN 'cancelled'
							WHEN 'internal' THEN 'internal'
							ELSE 'unknown'
						END
					ELSE 'unknown'
				END)
			WHERE error_type IS NOT NULL
				AND COALESCE(json_extract(meta, '$.errorKind'), '') = ''`,
		],
	},
	{
		// Version-12 marker: the `usage.connection` column itself is installed
		// by the schema inspection in openProjectDatabase before the chain
		// runs (same drift-guard pattern as the v11 run columns), because a
		// database whose usage table already carries the column — created
		// fresh at v12, then rolled back in version only — must not re-add
		// it. Rows written before the column existed carry NULL and render
		// as bare model ids — they are honestly unattributed.
		version: 12,
		statements: [],
	},
	{
		// Per-work persisted preparation state machine (D1). The store also
		// creates this table defensively for pre-release databases whose chain
		// was already partially applied, but fresh and normal migrated databases
		// receive it here.
		version: 13,
		statements: [
			`CREATE TABLE preparation_state (
				work_id TEXT PRIMARY KEY,
				status TEXT NOT NULL,
				stop_reason TEXT,
				failed_stage TEXT,
				error_code TEXT, error_message TEXT,
				blocked_kind TEXT, blocked_work_id TEXT, blocked_volume_id TEXT, blocked_label TEXT,
				updated_at INTEGER NOT NULL
			) STRICT`,
		],
	},
	{
		// Persisted per-stage preparation detail (counters and time-window
		// bounds as one JSON document): a failed/stopped preparation keeps how
		// far it got, and per-stage spend windows survive restarts (PREP-6,
		// COST-1). Rows written before the column existed carry NULL and fall
		// back to empty stages — the state machine itself never depended on it.
		version: 14,
		statements: [
			`ALTER TABLE preparation_state ADD COLUMN stages TEXT
				CHECK (stages IS NULL OR json_valid(stages))`,
		],
	},
	{
		// Pending results of interactive long actions (rewrite proposals and
		// image candidate sets the creator has not applied or discarded yet).
		// The backing files live in the project tree; this table tracks what
		// is still unhandled so surfaces can re-attach after navigation.
		version: 15,
		statements: [
			`CREATE TABLE pending_action (
				pending_id TEXT PRIMARY KEY,
				work_id TEXT NOT NULL REFERENCES work(work_id),
				kind TEXT NOT NULL CHECK (kind IN ('rewrite','candidates')),
				chapter_id TEXT, scene_id TEXT, asset_id TEXT,
				instruction TEXT,
				payload TEXT NOT NULL CHECK (json_valid(payload)),
				created_at INTEGER NOT NULL
			) STRICT`,
			'CREATE INDEX pending_action_work ON pending_action(work_id, kind)',
		],
	},
	{
		// Every round candidate a painter renders, keyed by its audit scope key
		// (`audit:<unit>:<round>:<index>`): the run-history page joins them to
		// the audit run of the same scope key. The webp thumbnail lives in the
		// content-addressed creator cache (`trace/<sha256>.webp`) and can be
		// LRU-swept — the row stays truthful about the round existing, the
		// reader reports a null path when the file is gone.
		version: 16,
		statements: [
			`CREATE TABLE trace_image (
				work_id TEXT NOT NULL,
				scope_key TEXT NOT NULL,
				asset_id TEXT,
				round INTEGER NOT NULL,
				idx INTEGER NOT NULL,
				cache_path TEXT NOT NULL,
				at INTEGER NOT NULL,
				PRIMARY KEY (work_id, scope_key)
			) STRICT`,
			'CREATE INDEX trace_image_work_asset ON trace_image(work_id, asset_id, at)',
		],
	},
	{
		// 视觉设定工作台（visual-direction 任务 06）：每张卡的草稿/定稿、
		// 候选版本历史、修改意见与当前生效指针。候选图片本体在工程目录，
		// 数据库只记版本关系。
		version: 17,
		statements: visualWorkbenchTables,
	},
	{
		version: 18,
		statements: ['ALTER TABLE asset ADD COLUMN depicts TEXT'],
	},
	{
		// 造型组永久性失败「已放弃自动重试」标记（visual-direction 任务 18）。
		version: 19,
		statements: [visualGroupFailureTable],
	},
]

// 回退重放的通用漂移守卫（v13–v18 逐条特判的一般化）：pre-release 窗口里
// 存在的库可能只是 user_version 被回退——对象本身（列、表、索引、虚拟表）
// 一个不缺。整条迁移链按对象存在性跳过而不是逐版本特判：真实旧库（对象
// 确实不存在）照跑不误，回退库幂等。检查以语句形状为准：
// - ALTER TABLE … ADD COLUMN：pragma_table_info 现查列名
// - CREATE TABLE / INDEX / VIRTUAL TABLE：sqlite_master 现查对象名
// 其余形状（RENAME / INSERT / DROP / UPDATE）不是加性对象，存在性检查
// 对它们恒为 false（照跑）——重建序列的幂等由 rebuildMigrations 整段
// 处理（见迁移循环）。
function migrationObjectExists(db: DatabaseSync, statement: string): boolean {
	const addColumn = statement.match(/^ALTER TABLE (\w+) ADD COLUMN (\w+)/i)
	if (addColumn) {
		const columns = db
			.prepare(`SELECT name FROM pragma_table_info('${addColumn[1]}')`)
			.all()
			.map((row) => String(Object.values(row)[0]))
		return columns.includes(addColumn[2])
	}
	const create = statement.match(/^CREATE (?:VIRTUAL )?(TABLE|INDEX) (\w+)/i)
	if (create) {
		const type = create[1].toLowerCase() === 'table' ? 'table' : 'index'
		const exists = db
			.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?')
			.get(type, create[2])
		return exists !== undefined
	}
	return false
}

// 含表重建序列（RENAME 旧表 → CREATE 新表 → 搬数据 → DROP → 改回名）的
// 迁移版本。重建不是加性对象，逐句存在性跳过会破坏序列（跳过 CREATE
// 但跑 RENAME/DROP 反而毁表）；同时重建要修复的旧形状约束在回退库里
// 本来就已是最终形状（fresh create 的 schema 是当前形状），整段重放
// 是空操作。真实旧库照跑不误：它们的重建序列每一步都需要执行。
// 中止恢复（上一次迁移在序列中途崩溃、临时表 _vN 残留）不在守卫范围——
// 那种库从来没能成功打开过，也不存在「回退后重开」的语义。
const rebuildMigrations = new Set([5, 8, 9, 10])
export function openProjectDatabase(path: string, create: boolean) {
	const db = new DatabaseSync(path)
	try {
		db.exec('PRAGMA busy_timeout = 5000')
		const version = db.prepare('PRAGMA user_version').get()?.user_version
		const unsupported = create
			? version !== 0
			: typeof version !== 'number' ||
				version < 1 ||
				version > projectDatabaseVersion
		if (unsupported) {
			throw new ProjectError(
				'unsupported_database',
				path,
				`schema version ${version}`,
			)
		}
		db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
		if (create) {
			db.exec(
				`BEGIN; ${schema} PRAGMA user_version = ${projectDatabaseVersion}; COMMIT;`,
			)
		} else if (
			typeof version === 'number' &&
			version < projectDatabaseVersion
		) {
			// The v11 backfill rewrites run rows through `meta`, `error_type`
			// and `error_message` — columns the migration chain never adds,
			// because the v1 schema was born with them. Databases whose `run`
			// table carries a reduced column set (surviving pre-release
			// databases and minimal legacy layouts) cannot even accept a
			// runtime run insert, which always writes `meta`; the columns are
			// installed here before the chain runs. Schema inspection, not
			// error recovery, decides which are missing. Rows from before the
			// columns existed carry NULLs, so the v11 backfill — keyed on
			// `error_type IS NOT NULL` — leaves them untouched, and databases
			// that already carry the columns skip the ALTERs entirely.
			const runColumns = new Set(
				db
					.prepare("SELECT name FROM pragma_table_info('run')")
					.all()
					.map((row) => String(Object.values(row)[0])),
			)
			if (!runColumns.has('error_type'))
				db.exec('ALTER TABLE run ADD COLUMN error_type TEXT')
			if (!runColumns.has('error_message'))
				db.exec('ALTER TABLE run ADD COLUMN error_message TEXT')
			if (!runColumns.has('meta'))
				db.exec('ALTER TABLE run ADD COLUMN meta TEXT CHECK (json_valid(meta))')
			// The v12 usage connection column rides the same inspection: real
			// v1–v11 databases never carry it, while a fresh v12 database that
			// was rolled back in version only already does.
			const usageColumnsPresent = new Set(
				db
					.prepare("SELECT name FROM pragma_table_info('usage')")
					.all()
					.map((row) => String(Object.values(row)[0])),
			)
			// Minimal synthetic layouts (tests) may lack the table entirely;
			// nothing in the runtime depends on it there, so only a present
			// usage table gains the column.
			if (
				usageColumnsPresent.size > 0 &&
				!usageColumnsPresent.has('connection')
			)
				db.exec('ALTER TABLE usage ADD COLUMN connection TEXT')
			for (const migration of migrations) {
				if (typeof version !== 'number' || migration.version <= version)
					continue
				db.exec('BEGIN')
				try {
					// 重建序列（v5 asset、v8/v10 checkpoint、v9 file_write_intent）
					// 在回退库上整段跳过：序列要修复的旧形状约束在回退库里本来就
					// 已是最终形状（fresh create 的 schema 是当前形状），重放是
					// 空操作，而逐句跑反而在第一步 RENAME 就崩。真实旧库（对象
					// 处于旧形状）照跑——判断不依赖形状探测而依赖重放语境本身：
					// 只有「库已是当前形状、仅版本号回退」才会让整个序列变成
					// 空操作，真实旧库的序列每一步都必要且不会触发守卫。
					// 加性对象（列、表、索引）逐句按存在性跳过——v13–v18 曾有的
					// 逐版本特判全部由 migrationObjectExists 一般化覆盖。
					if (rebuildMigrations.has(migration.version)) {
						// 探测序列产物是否已是当前形状；是则整段重放为空
						// 操作，跳过并把版本号推进。
						// 探测点必须区分「重建前的旧形状」与「重建后的当前
						// 形状」——重建序列不改对象名就分辨不了，所以锚定
						// 重建生效后才可能存在的形状证据或更晚对象（回退库
						// 里它们天生存在，真实旧库里它们不可能存在）：
						// - v5：asset 表 sql 里的 needs_attention CHECK 文本
						//   （直接形状证据）——v5 重建的全部意义就是把这个
						//   状态加进 CHECK，真实 pre-v5 库的旧 CHECK 没有它，
						//   回退库的当前形状 CHECK 必有它。不能锚 asset_pending
						//   索引：它 v1 时代的基座 schema 就存在（v5 序列末尾
						//   的 CREATE INDEX 只是补回 DROP 连带删掉的同名索引），
						//   真实 pre-v5 库带着它，锚它会把真实旧库误判成
						//   已重放而跳过重建，旧 CHECK 永远拒绝 needs_attention；
						// - v8：v9 才出生的 resynthesis_job 表——v8/v9 的
						//   重建是同一组 CHECK/FK 形状修正的连用对，回退库
						//   要么两个都不需要要么两个都需要，用 v9 的新表
						//   作锚点，真实 v8 库（没有它）照跑不误；
						// - v9：重建后的 file_write_intent 带 owner_only 列
						//   （直接形状证据）；
						// - v10：v13 才出生的 preparation_state 表——v10
						//   自身的重建不改任何列或 CHECK（只重挂 FK），
						//   没有自身的形状证据；用链上更晚的加性对象作锚
						//   依据与 v8 相同：能到这里的真实旧库按版本链
						//   推进，绝不会有 v13 的表。
						const tableSql = (name: string) =>
							String(
								(
									db
										.prepare(
											"SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
										)
										.get(name) as { sql?: string } | undefined
								)?.sql ?? '',
							)
						const replayed = (() => {
							if (migration.version === 5)
								return tableSql('asset').includes('needs_attention')
							if (migration.version === 8)
								return (
									db
										.prepare(
											"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resynthesis_job'",
										)
										.get() !== undefined
								)
							if (migration.version === 10)
								return (
									db
										.prepare(
											"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'preparation_state'",
										)
										.get() !== undefined
								)
							if (migration.version === 9)
								return tableSql('file_write_intent').includes('owner_only')
							return false
						})()
						if (replayed) {
							db.exec(`PRAGMA user_version = ${migration.version}`)
							db.exec('COMMIT')
							continue
						}
					}
					for (const statement of migration.statements) {
						if (migrationObjectExists(db, statement)) continue
						db.exec(statement)
					}
					db.exec(`PRAGMA user_version = ${migration.version}`)
					db.exec('COMMIT')
				} catch (error) {
					// Cleanup path: the migration failure itself propagates via the
					// rethrow below; this only rolls back the partial transaction.
					db.exec('ROLLBACK')
					throw error
				}
			}
		}
		return db
	} catch (error) {
		// Cleanup path: the open/migration failure itself propagates via the
		// rethrow below; this only releases the half-opened database handle.
		db.close()
		throw error
	}
}

const taskRecord = compile(projectTaskSchema)
const selectTask = `SELECT task_id AS taskId, work_id AS workId, kind, ref_id AS refId,
	status, phase, priority, seq, created_at AS createdAt FROM task`

function decodeTask(row: unknown): ProjectTask {
	const result = taskRecord.validate(row)
	if (!result.ok) throw new Error('Invalid task row in project.db')
	return result.value
}

export class ProjectTasks {
	constructor(private readonly db: DatabaseSync) {}

	registerWork(work: ProjectWork, createdAt = Date.now()) {
		this.db
			.prepare(`
			INSERT INTO work (work_id, title, queue_pos, created_at)
			SELECT ?, ?, COALESCE(MAX(queue_pos), 0) + 1, ? FROM work
		`)
			.run(work.workId, work.title, createdAt)
	}

	enqueue(input: NewProjectTask): ProjectTask {
		const {
			taskId,
			workId,
			kind,
			refId,
			priority = 0,
			createdAt = Date.now(),
		} = input
		decodeTask({
			taskId,
			workId,
			kind,
			refId,
			priority,
			createdAt,
			status: 'queued',
			phase: 'queued',
			seq: 1,
		})
		this.db
			.prepare(`
			INSERT INTO task (task_id, work_id, kind, ref_id, priority, created_at, seq)
			SELECT ?, ?, ?, ?, ?, ?, COALESCE(MAX(seq), 0) + 1 FROM task
		`)
			.run(taskId, workId, kind, refId, priority, createdAt)
		return decodeTask(
			this.db.prepare(`${selectTask} WHERE task_id = ?`).get(taskId),
		)
	}

	list(workId: string): ProjectTask[] {
		return this.db
			.prepare(`${selectTask} WHERE work_id = ? ORDER BY seq`)
			.all(workId)
			.map(decodeTask)
	}
}
