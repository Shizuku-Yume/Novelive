import type { SchemaFragment } from './types'

export const filesSchema: SchemaFragment = {
	id: 'files',
	statements: [],
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS file_write_intent (
		intent_id TEXT PRIMARY KEY,
		path TEXT NOT NULL,
		content ANY,
		created_at INTEGER NOT NULL,
		owner_only INTEGER NOT NULL DEFAULT 0
	) STRICT`,
	],
}
