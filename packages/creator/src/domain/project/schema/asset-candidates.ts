import type { SchemaFragment } from './types'

export const assetCandidatesSchema: SchemaFragment = {
	id: 'asset-candidates',
	coreTables: [
		'asset_candidate_group',
		'asset_candidate_target',
		'asset_candidate',
		'asset_reference',
	],
	auxiliaryStatements: [
		`CREATE TABLE IF NOT EXISTS asset_candidate_portrait (
			candidate_id TEXT PRIMARY KEY REFERENCES asset_candidate ON DELETE CASCADE,
			content_id TEXT NOT NULL,
			direction TEXT NOT NULL CHECK (direction IN ('unknown','left','front','right')),
			asymmetric INTEGER CHECK (asymmetric IN (0,1))
		) STRICT`,
		`CREATE TABLE IF NOT EXISTS asset_candidate_sibling (
			candidate_id TEXT PRIMARY KEY REFERENCES asset_candidate ON DELETE CASCADE,
			primary_id TEXT NOT NULL REFERENCES asset_candidate ON DELETE CASCADE
		) STRICT`,
	],
	statements: [
		`CREATE TABLE asset_candidate_group (
			work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
			group_id TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (work_id, group_id)
		) STRICT`,
		`CREATE TABLE asset_candidate_target (
			work_id TEXT NOT NULL,
			group_id TEXT NOT NULL,
			asset_id TEXT NOT NULL,
			decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','adopted','abandoned')),
			PRIMARY KEY (work_id, group_id, asset_id),
			FOREIGN KEY (work_id, group_id) REFERENCES asset_candidate_group(work_id, group_id)
				ON DELETE CASCADE
		) STRICT`,
		`CREATE TABLE asset_candidate (
			candidate_id TEXT PRIMARY KEY,
			work_id TEXT NOT NULL,
			group_id TEXT NOT NULL,
			asset_id TEXT NOT NULL,
			file_path TEXT NOT NULL,
			target_revision INTEGER NOT NULL CHECK (target_revision >= 0),
			base_asset_id TEXT,
			style_ref_json TEXT CHECK (style_ref_json IS NULL OR json_valid(style_ref_json)),
			base_ref_json TEXT CHECK (base_ref_json IS NULL OR json_valid(base_ref_json)),
			session_id TEXT REFERENCES session(session_id) ON DELETE SET NULL,
			prompt_summary TEXT,
			inspection_summary TEXT,
			state TEXT NOT NULL CHECK (state IN ('pending','adopted','rejected')),
			created_at INTEGER NOT NULL,
			FOREIGN KEY (work_id, group_id, asset_id)
				REFERENCES asset_candidate_target(work_id, group_id, asset_id) ON DELETE CASCADE
		) STRICT`,
		'CREATE INDEX idx_candidate_target ON asset_candidate(work_id, group_id, asset_id, created_at)',
		'CREATE INDEX idx_candidate_asset ON asset_candidate(work_id, asset_id, created_at)',
		`CREATE TABLE asset_reference (
			reference_id TEXT PRIMARY KEY,
			work_id TEXT NOT NULL REFERENCES work(work_id) ON DELETE CASCADE,
			asset_id TEXT NOT NULL,
			file_path TEXT NOT NULL,
			filename TEXT NOT NULL,reference_kind TEXT,note TEXT,
			created_at INTEGER NOT NULL
		) STRICT`,
		'CREATE INDEX idx_asset_reference ON asset_reference(work_id, asset_id, created_at)',
	],
}
