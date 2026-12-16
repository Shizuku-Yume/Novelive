import { ASSET_KINDS, ASSET_SCOPE_LEVELS, ASSET_STATUSES } from '../types'
import { sqlList } from './sql'
import type { SchemaFragment } from './types'

export const assetsSchema: SchemaFragment = {
	id: 'assets',
	coreTables: ['asset'],
	statements: [
		`CREATE TABLE asset (
		work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
		asset_id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN (${sqlList(ASSET_KINDS)})),
		scope_level TEXT NOT NULL CHECK (scope_level IN (${sqlList(ASSET_SCOPE_LEVELS)})),
		scope_id TEXT NOT NULL,
		base_asset_id TEXT,
		file_path TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN (${sqlList(ASSET_STATUSES)})),
		placeholder_ref TEXT,
		current_content_json TEXT CHECK (current_content_json IS NULL OR json_valid(current_content_json)),
		revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
		depicts_json TEXT CHECK (depicts_json IS NULL OR json_valid(depicts_json)),
		metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata_json)),
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		PRIMARY KEY (work_id, asset_id)
	) STRICT`,
		'CREATE INDEX idx_asset_work_base ON asset(work_id, base_asset_id)',
		'CREATE INDEX idx_asset_work_kind_status ON asset(work_id, kind, status)',
	],
}
