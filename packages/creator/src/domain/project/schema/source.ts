import type { SchemaFragment } from './types'

export const sourceSchema: SchemaFragment = {
	id: 'source',
	coreTables: ['source_anchor', 'source_location'],
	statements: [
		`CREATE TABLE source_anchor (
      anchor_id INTEGER PRIMARY KEY,
      source_work_id TEXT NOT NULL,
      import_id TEXT NOT NULL,
      original_chapter_id TEXT NOT NULL,
      original_paragraph_id TEXT NOT NULL,
      original_seq INTEGER NOT NULL,
      body TEXT NOT NULL,
      images_json TEXT NOT NULL CHECK(json_valid(images_json)),
      UNIQUE (source_work_id, import_id, original_chapter_id, original_paragraph_id),
      UNIQUE (import_id, original_seq)
    ) STRICT`,
		`CREATE TABLE source_location (
      anchor_id INTEGER PRIMARY KEY REFERENCES source_anchor(anchor_id) ON DELETE CASCADE,
      work_id TEXT NOT NULL,
      volume_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      chapter_title TEXT NOT NULL,
      paragraph_id TEXT NOT NULL,
      chapter_seq INTEGER NOT NULL,
      paragraph_seq INTEGER NOT NULL,
      UNIQUE (work_id, chapter_id, paragraph_id)
    ) STRICT`,
		'CREATE INDEX source_reading_order ON source_location(work_id,chapter_seq,paragraph_seq)',
	],
	auxiliaryStatements: [
		`CREATE VIRTUAL TABLE IF NOT EXISTS source_paragraph USING fts5(
    text,
    work_id UNINDEXED,
    chapter_id UNINDEXED,
    paragraph_id UNINDEXED,
    tokenize = 'trigram'
  )`,
	],
}
