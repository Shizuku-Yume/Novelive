import type { SchemaFragment } from './types'

export const pendingSchema: SchemaFragment = {
	id: 'pending',
	statements: [],
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS pending_action (
		pending_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		kind TEXT NOT NULL CHECK (kind IN ('rewrite','candidates','custom-mark')),
		chapter_id TEXT,
		scene_id TEXT,
		asset_id TEXT,
		instruction TEXT,
		payload TEXT NOT NULL CHECK (json_valid(payload)),
		created_at INTEGER NOT NULL
	) STRICT`,
		'CREATE INDEX IF NOT EXISTS pending_action_work ON pending_action(work_id, kind)',
	],
}
