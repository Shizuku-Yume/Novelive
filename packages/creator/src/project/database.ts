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

export const projectDatabaseVersion = 16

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
			`INSERT INTO asset_v5 SELECT * FROM asset`,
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
			'INSERT INTO production_checkpoint SELECT * FROM production_checkpoint_v7',
			'INSERT INTO production_checkpoint_file SELECT * FROM production_checkpoint_file_v7',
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
			'INSERT INTO production_checkpoint_file SELECT * FROM production_checkpoint_file_v9',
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
]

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
					for (const statement of migration.statements) {
						// The preparation_state objects are the ones a pre-release
						// database can already carry: the store's defensive
						// ensureSchema creates the table (and later the stages
						// column) ahead of the chain while the database still sits
						// at user_version 12/13, and SQLite knows neither CREATE
						// TABLE nor ADD COLUMN IF NOT EXISTS for a STRICT table —
						// schema inspection, not error recovery, skips them.
						if (
							migration.version === 13 &&
							statement.startsWith('CREATE TABLE preparation_state')
						) {
							const exists = db
								.prepare(
									"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'preparation_state'",
								)
								.get()
							if (exists) continue
						}
						if (
							migration.version === 14 &&
							statement.startsWith('ALTER TABLE preparation_state ADD COLUMN')
						) {
							const columns = db
								.prepare(
									"SELECT name FROM pragma_table_info('preparation_state')",
								)
								.all()
								.map((row) => String(Object.values(row)[0]))
							if (columns.includes('stages')) continue
						}
						if (
							migration.version === 15 &&
							statement.startsWith('CREATE TABLE pending_action')
						) {
							// Same drift guard as v13/v14: a database created fresh at
							// v15 carries pending_action from birth; one that was rolled
							// back in user_version only (pre-release window) must not
							// die on the duplicate CREATE.
							const exists = db
								.prepare(
									"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_action'",
								)
								.get()
							if (exists) continue
						}
						if (
							migration.version === 15 &&
							statement.startsWith('CREATE INDEX pending_action_work')
						) {
							const exists = db
								.prepare(
									"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'pending_action_work'",
								)
								.get()
							if (exists) continue
						}
						if (
							migration.version === 16 &&
							statement.startsWith('CREATE TABLE trace_image')
						) {
							// Same drift guard as v13–v15: a database created fresh at
							// v16 carries trace_image from birth; one that was rolled
							// back in user_version only must not die on the duplicate
							// CREATE.
							const exists = db
								.prepare(
									"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trace_image'",
								)
								.get()
							if (exists) continue
						}
						if (
							migration.version === 16 &&
							statement.startsWith('CREATE INDEX trace_image_work_asset')
						) {
							const exists = db
								.prepare(
									"SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'trace_image_work_asset'",
								)
								.get()
							if (exists) continue
						}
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
