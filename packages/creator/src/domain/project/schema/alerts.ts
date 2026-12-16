import type { SchemaFragment } from './types'

export const alertsSchema: SchemaFragment = {
	id: 'alerts',
	coreTables: ['crew_alert'],
	statements: [
		`CREATE TABLE crew_alert(
		alert_id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		item_id TEXT, source_revision TEXT NOT NULL CHECK(json_valid(source_revision)), kind TEXT NOT NULL CHECK(kind IN ('confirm','attention','chapter_ready','work_done')),
		route TEXT NOT NULL CHECK(json_valid(route)), created_at INTEGER NOT NULL,read_at INTEGER,
		CHECK (item_id IS NOT NULL OR kind IN ('chapter_ready','work_done'))
	) STRICT`,
		'CREATE INDEX alerts_by_work ON crew_alert(work_id,created_at,alert_id)',
	],
}
