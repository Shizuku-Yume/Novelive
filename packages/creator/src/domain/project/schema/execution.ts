import type { SchemaFragment } from './types'

export const executionSchema: SchemaFragment = {
	id: 'execution',
	coreTables: ['task_execution', 'model_request'],
	statements: [
		`CREATE TABLE task_execution (
			execution_id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL, task_kind TEXT, dependency_ids TEXT NOT NULL DEFAULT '[]', target_id TEXT,
			work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
			batch_id TEXT,
			session_id TEXT REFERENCES session(session_id) ON DELETE SET NULL,
			tail_entry_id TEXT,
			input_ref TEXT NOT NULL CHECK (json_valid(input_ref)),
			status TEXT NOT NULL CHECK (status IN ('pending','queued','held','running','interrupted','resumed','delivered','superseded')),
			pending_intents TEXT CHECK (pending_intents IS NULL OR json_valid(pending_intents)),
			started_at INTEGER,
			interrupted_at INTEGER,
			interrupt_reason TEXT,
			resume_ref TEXT UNIQUE,
			resumes_execution_id TEXT UNIQUE REFERENCES task_execution(execution_id),
			finished_at INTEGER,
			result_ref TEXT
		) STRICT`,
		'CREATE INDEX idx_execution_work_status ON task_execution(work_id, status)',
		'CREATE INDEX idx_execution_session ON task_execution(session_id, status)',
		`CREATE TABLE model_request (
			request_key TEXT PRIMARY KEY,
			execution_id TEXT NOT NULL REFERENCES task_execution(execution_id) ON DELETE CASCADE,
			target_id TEXT NOT NULL,
			provider_ref TEXT,
   retry_approved_at INTEGER,verification_unavailable INTEGER NOT NULL DEFAULT 0,
			state TEXT NOT NULL CHECK (state IN ('requested','accepted','delivered','unknown','rejected')),
			result_ref TEXT
		) STRICT`,
		'CREATE INDEX idx_request_execution ON model_request(execution_id)',
	],
}
