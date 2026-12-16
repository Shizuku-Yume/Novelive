import { workStatuses } from '../../../contract/refs'
import { CHAPTER_STATUSES } from '../types'
import { sqlList } from './sql'
import type { SchemaFragment } from './types'

export const workSchema: SchemaFragment = {
	id: 'work',
	coreTables: ['work', 'chapter'],
	statements: [
		`CREATE TABLE work (
		work_id TEXT PRIMARY KEY,
		volume_id TEXT NOT NULL,
		title TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN (${sqlList(workStatuses)})),
		revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
		outline_revision INTEGER NOT NULL DEFAULT 1,
        illustration_choices TEXT, original_outline TEXT, outline_draft TEXT, outline_sections TEXT,
        production_requested INTEGER NOT NULL DEFAULT 0,manual_stop INTEGER NOT NULL DEFAULT 0,queue_priority INTEGER NOT NULL DEFAULT 0,
        queue_order INTEGER,queue_revision INTEGER NOT NULL DEFAULT 0,queue_reason TEXT,queue_time INTEGER,resume_required INTEGER NOT NULL DEFAULT 0,
        resume_chapter_id TEXT,items_seq INTEGER NOT NULL DEFAULT 0,projection_seq INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,

		`CREATE TABLE chapter (
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		chapter_id TEXT NOT NULL,
		volume_id TEXT NOT NULL,
		title TEXT NOT NULL,
		seq INTEGER NOT NULL CHECK (seq >= 0),
		status TEXT NOT NULL CHECK (status IN (${sqlList(CHAPTER_STATUSES)})),
		priority_order INTEGER, participates_in_adaptation INTEGER NOT NULL DEFAULT 1,
		published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
		publication_id TEXT, projection_seq INTEGER NOT NULL DEFAULT 0,
		revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, chapter_id)
	) STRICT`,
		'CREATE INDEX idx_chapter_work_seq ON chapter(work_id, seq)',
	],
}
