import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { importTxt } from '../../packages/creator/src/import/txt'
import { Project } from '../../packages/creator/src/project'
import { SourceIndex } from '../../packages/creator/src/source-index'

let directory: string | undefined
afterEach(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
	directory = undefined
})

const book = Buffer.from(
	['第一卷 风起', '第一章 钥匙', '沈复字三白。', '余忆童稚时。', ''].join('\n'),
)

async function createProject() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-migration-'))
	const root = join(directory, 'project')
	const project = await Project.create(root, {
		formatVersion,
		seriesId: 'series',
		title: '浮生六记',
		volumeIds: [],
	})
	await importTxt(project, book, {
		title: '浮生六记',
		language: 'zh-CN',
		encoding: 'utf-8',
	})
	project.close()
	return root
}

test('import indexes chapters so CJK search hits right after import', async () => {
	const root = await createProject()
	using project = await Project.open(root)
	const workId = (
		await project.read(projectFiles.work('v0001', await onlyWorkId(project)))
	).workId
	const index = new SourceIndex(project.database)
	const hits = index.search(workId, '沈复').hits
	expect(hits).toHaveLength(1)
	expect(hits[0].chapterId).toBe('ch0001')
	expect(hits[0].paragraphId).toBe('p0001')
})

async function onlyWorkId(project: Project) {
	const volume = await project.read(projectFiles.volume('v0001'))
	return volume.workIds[0]
}

test('opening a pre-index (v1) database backfills the FTS content once', async () => {
	const root = await createProject()
	// Simulate a project written before the index existed: drop the table and
	// roll user_version back to the baseline.
	const path = join(root, projectFiles.database)
	const raw = new DatabaseSync(path)
	raw.exec('PRAGMA foreign_keys = OFF')
	raw.exec('DROP TABLE source_paragraph')
	raw.exec('DROP TABLE agent_run')
	raw.exec('DROP TABLE agent_event')
	raw.exec('DROP TABLE file_write_intent')
	raw.exec('DROP TABLE resynthesis_job')
	raw.exec('DROP TABLE production_checkpoint_file')
	raw.exec('DROP TABLE production_checkpoint')
	raw.exec('DROP TABLE IF EXISTS pending_action')
	raw.exec('PRAGMA user_version = 1')
	raw.close()

	using project = await Project.open(root)
	const workId = await onlyWorkId(project)
	const index = new SourceIndex(project.database)
	// Backfill ran during Project.open.
	expect(index.search(workId, '沈复').hits).toHaveLength(1)
	expect(index.search(workId, '童稚').hits[0]?.paragraphId).toBe('p0002')
	// The schema migration restored the table definition.
	const table = project.database
		.prepare("SELECT sql FROM sqlite_master WHERE name = 'source_paragraph'")
		.get() as { sql: string }
	expect(table.sql).toContain('trigram')
})

test('reopening does not re-backfill or lose indexed content', async () => {
	const root = await createProject()
	{
		using project = await Project.open(root)
		const workId = await onlyWorkId(project)
		const index = new SourceIndex(project.database)
		expect(index.search(workId, '沈复').hits).toHaveLength(1)
	}
	using project = await Project.open(root)
	const workId = await onlyWorkId(project)
	const index = new SourceIndex(project.database)
	expect(index.search(workId, '沈复').hits).toHaveLength(1)
})
