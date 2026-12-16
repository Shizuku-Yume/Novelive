import type { SchemaFragment } from './types'
export const reworkSchema: SchemaFragment = {
	id: 'rework',
	statements: [],
	auxiliaryStatements: [
		'CREATE TABLE IF NOT EXISTS detached_execution(execution_id TEXT PRIMARY KEY REFERENCES task_execution ON DELETE CASCADE) STRICT',
		`CREATE TABLE IF NOT EXISTS rework_batch (
 batch_id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,proposal_id TEXT UNIQUE REFERENCES proposal ON DELETE CASCADE,
 kind TEXT NOT NULL,preview TEXT NOT NULL CHECK(json_valid(preview)), created_at INTEGER NOT NULL
 ) STRICT`,
		`CREATE TABLE IF NOT EXISTS rework_target(
 batch_id TEXT NOT NULL REFERENCES rework_batch ON DELETE CASCADE, target_id TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES work ON DELETE CASCADE,
 kind TEXT NOT NULL,input_ref TEXT NOT NULL,task_id TEXT UNIQUE,execution_id TEXT,status TEXT NOT NULL,output_ref TEXT,error_ref TEXT,group_id TEXT,
 PRIMARY KEY(batch_id,target_id)
 ) STRICT`,
		'CREATE INDEX IF NOT EXISTS rework_by_work ON rework_target(work_id,status)',
		`CREATE TABLE IF NOT EXISTS scene_source(work_id TEXT NOT NULL,chapter_id TEXT NOT NULL,scene_id TEXT NOT NULL,anchor_id INTEGER NOT NULL REFERENCES source_anchor,PRIMARY KEY(work_id,chapter_id,anchor_id), FOREIGN KEY(work_id,chapter_id) REFERENCES chapter ON DELETE CASCADE) STRICT`,
	],
}
