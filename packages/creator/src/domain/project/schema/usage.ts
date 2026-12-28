import { crewRoles } from '../../../contract/refs'
import { usageOrigins } from '../../../contract/usage'
import { sqlList } from './sql'
import type { SchemaFragment } from './types'

export const usageColumnsV2 = [
	'cache_write_tokens INTEGER CHECK (cache_write_tokens >= 0)',
	`origin TEXT CHECK (origin IN (${sqlList(usageOrigins)}))`,
	'elapsed_ms INTEGER CHECK (elapsed_ms >= 0)',
]

export const usageSchema: SchemaFragment = {
	id: 'usage',
	coreTables: ['usage'],
	// 老工程的回执不补猜步骤；新请求的归属与回执一对一，计数仍只保存在 usage。
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS usage_step (
			request_key TEXT PRIMARY KEY REFERENCES usage(request_key) ON DELETE CASCADE,
			step_id TEXT NOT NULL, custom_label TEXT
		) STRICT`,
	],
	statements: [
		`CREATE TABLE usage (
		request_key TEXT PRIMARY KEY,
		kind TEXT NOT NULL CHECK (kind IN ('text','image')),
		chapter_id TEXT,
		task_id TEXT,
		settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		session_id TEXT REFERENCES session(session_id) ON DELETE SET NULL,
		role TEXT NOT NULL CHECK (role IN (${sqlList(crewRoles)})),
		model TEXT NOT NULL,
		connection TEXT NOT NULL,
		input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
		output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
		cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
		image_count INTEGER NOT NULL DEFAULT 0 CHECK (image_count >= 0),
		created_at INTEGER NOT NULL,
		${usageColumnsV2.join(',\n')}
	) STRICT`,
		'CREATE INDEX idx_usage_work_created ON usage(work_id, created_at)',
		'CREATE INDEX idx_usage_created ON usage(created_at)',
		'CREATE INDEX idx_usage_chapter_created ON usage(work_id, chapter_id, created_at)',
		'CREATE INDEX idx_usage_task_created ON usage(task_id, created_at)',
		'CREATE INDEX idx_usage_work_model ON usage(work_id, model)',
	],
}
