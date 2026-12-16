import { anchorKinds, crewRoles } from '../../../contract/refs'
import { sessionOrigins, sessionStatuses } from '../../../contract/sessions'
import { ENTRY_KINDS } from '../types'
import { sqlList } from './sql'
import type { SchemaFragment } from './types'

export const sessionsSchema: SchemaFragment = {
	id: 'sessions',
	coreTables: ['session', 'session_entry', 'anchor_redirect', 'crew_draft'],
	statements: [
		`CREATE TABLE session (
		session_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		role TEXT NOT NULL CHECK (role IN (${sqlList(crewRoles)})),
		anchor_kind TEXT NOT NULL CHECK (anchor_kind IN (${sqlList(anchorKinds)})),
		anchor_id TEXT NOT NULL,
		linked_session_id TEXT REFERENCES session(session_id) ON DELETE SET NULL,
		title TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN (${sqlList(sessionStatuses)})),
		origin TEXT NOT NULL CHECK (origin IN (${sqlList(sessionOrigins)})),
		scope_refs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scope_refs)),
		last_entry_id TEXT,
		last_preview TEXT,
		progress_json TEXT CHECK (progress_json IS NULL OR json_valid(progress_json)),
		input_hash TEXT,
		steered INTEGER NOT NULL DEFAULT 0 CHECK (steered IN (0, 1)),
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
		'CREATE INDEX idx_session_anchor ON session(work_id, role, anchor_kind, anchor_id)',
		'CREATE INDEX idx_session_work_status ON session(work_id, status)',

		`CREATE TABLE session_entry (
		entry_id TEXT PRIMARY KEY,
		session_id TEXT NOT NULL REFERENCES session(session_id) ON DELETE CASCADE,
		seq INTEGER NOT NULL CHECK (seq >= 1),
		kind TEXT NOT NULL CHECK (kind IN (${sqlList(ENTRY_KINDS)})),
		actor TEXT NOT NULL,
		origin TEXT NOT NULL CHECK (origin IN (${sqlList(sessionOrigins)})),
		executor_role TEXT NOT NULL CHECK (executor_role IN (${sqlList(crewRoles)})),
		task_id TEXT,
		execution_id TEXT,
		reply_to_entry_id TEXT REFERENCES session_entry(entry_id),
		decision_ref TEXT CHECK (decision_ref IS NULL OR json_valid(decision_ref)),
		effective_at TEXT,
		focus_json TEXT CHECK (focus_json IS NULL OR json_valid(focus_json)),
		content_json TEXT NOT NULL CHECK (json_valid(content_json)),
		created_at INTEGER NOT NULL,
		UNIQUE (session_id, seq)
	) STRICT`,
		`CREATE TABLE anchor_redirect (
			work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
			kind TEXT NOT NULL CHECK (kind IN (${sqlList(anchorKinds)})),
			old_id TEXT NOT NULL,
			old_label TEXT NOT NULL,
			successor_ids TEXT NOT NULL CHECK (json_valid(successor_ids)),
			PRIMARY KEY (work_id,kind,old_id)
		) STRICT`,
		`CREATE TABLE crew_draft (
			work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
			kind TEXT NOT NULL CHECK (kind IN ('session','script','review','settings')),
			owner_id TEXT NOT NULL,
			part_id TEXT NOT NULL,
			draft_id TEXT NOT NULL,
			base_revision TEXT NOT NULL,
			base_fields TEXT CHECK (base_fields IS NULL OR json_valid(base_fields)),
			content TEXT NOT NULL CHECK (json_valid(content)),
			updated_at INTEGER NOT NULL,
			PRIMARY KEY(work_id,kind,owner_id,part_id,base_revision)
		) STRICT`,
		'CREATE INDEX idx_session_entry_seq ON session_entry(session_id, seq)',
	],
}
