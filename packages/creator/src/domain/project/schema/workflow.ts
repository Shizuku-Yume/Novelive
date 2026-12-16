import { ruleRoles } from '../../../contract/refs'
import { WORKFLOW_SCOPE_KINDS } from '../types'
import { sqlList } from './sql'
import type { SchemaFragment } from './types'

export const workflowSchema: SchemaFragment = {
	id: 'workflow',
	coreTables: ['workflow_plan', 'role_rule'],
	statements: [
		`CREATE TABLE workflow_plan (
		plan_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		scope_kind TEXT NOT NULL CHECK (scope_kind IN (${sqlList(WORKFLOW_SCOPE_KINDS)})),
		scope_id TEXT NOT NULL,
		steps_json TEXT NOT NULL CHECK (json_valid(steps_json)),
		updated_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		UNIQUE (work_id, scope_kind, scope_id)
	) STRICT`,

		`CREATE TABLE role_rule (
		rule_id TEXT PRIMARY KEY,
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		role TEXT NOT NULL CHECK (role IN (${sqlList(ruleRoles)})),
		scope_chapter_id TEXT,
		text TEXT NOT NULL,
		enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
		source_session_id TEXT REFERENCES session(session_id) ON DELETE SET NULL,
		created_at INTEGER NOT NULL
	) STRICT`,
		'CREATE INDEX idx_role_rule_work_role ON role_rule(work_id, role, enabled)',
	],
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS role_rule_first_edit (
			rule_id TEXT PRIMARY KEY REFERENCES role_rule(rule_id) ON DELETE CASCADE,
			edit_ref TEXT NOT NULL CHECK(json_valid(edit_ref))
		) STRICT`,
	],
}
