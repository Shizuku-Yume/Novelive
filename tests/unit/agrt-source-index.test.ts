import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, expect, test } from 'vitest'
import { Project } from '../../packages/creator/src/project'
import {
	readChapterParagraphs,
	SourceIndex,
} from '../../packages/creator/src/source-index'

const workId = 'f947f6e9-b854-4b16-b322-6aad47eb5df8'
const paragraphs = [
	{ id: 'p0001', text: '沈复字三白，号梅逸，江苏苏州人。' },
	{ id: 'p0002', text: '余忆童稚时，能张目对日，明察秋毫。' },
	{ id: 'p0003', text: '见藐小之物必细察其纹理，故时有物外之趣。' },
]
const english = [
	{ id: 'p0001', text: 'Ada found a key beneath the tower stairs.' },
	{ id: 'p0002', text: 'The tower was locked at dusk.' },
]

let directory: string
afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

async function fixture() {
	directory = await mkdtemp(join(tmpdir(), 'novelive-source-index-'))
	const project = await Project.create(join(directory, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '浮生六记',
		volumeIds: [],
	})
	return project
}

test('creates the trigram FTS5 table in a fresh project database', async () => {
	using project = await fixture()
	const table = project.database
		.prepare(
			"SELECT sql FROM sqlite_master WHERE name = 'source_paragraph' AND type = 'table'",
		)
		.get() as { sql: string } | undefined
	expect(table?.sql).toContain('fts5')
	expect(table?.sql).toContain('trigram')
})

test('CJK search hits exact substrings regardless of word boundaries', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)

	for (const [query, expected] of [
		['沈复', ['p0001']],
		['三白', ['p0001']],
		['号梅逸', ['p0001']],
		['童稚', ['p0002']],
		['明察秋毫', ['p0002']],
		['察其纹理', ['p0003']],
	] as const) {
		const page = index.search(workId, query)
		expect(page.hits.map((hit) => hit.paragraphId)).toEqual([...expected])
		expect(page.cursor).toBeUndefined()
	}

	const none = index.search(workId, '不存在的人名')
	expect(none.hits).toEqual([])
})

test('latin search is case-insensitive and matches inside words', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', english)

	expect(
		index
			.search(workId, 'TOWER')
			.hits.map((hit) => hit.paragraphId)
			.sort(),
	).toEqual(['p0001', 'p0002'])
	expect(index.search(workId, 'beneath the').hits).toHaveLength(1)
})

test('multi-token queries require all tokens in one paragraph', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)

	const both = index.search(workId, '沈复 苏州')
	expect(both.hits.map((hit) => hit.paragraphId)).toEqual(['p0001'])
	const split = index.search(workId, '沈复 童稚')
	expect(split.hits).toEqual([])
})

test('chapter filter narrows hits and empty filter is rejected', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)
	index.updateChapter(workId, 'ch0002', [
		{ id: 'p0001', text: '沈复泛舟太湖。' },
	])

	expect(index.search(workId, '沈复').hits).toHaveLength(2)
	const filtered = index.search(workId, '沈复', { chapterIds: ['ch0002'] })
	expect(filtered.hits).toHaveLength(1)
	expect(filtered.hits[0].chapterId).toBe('ch0002')
	expect(() => index.search(workId, '沈复', { chapterIds: [] })).toThrow()
})

test('incremental maintenance: update replaces a chapter without touching others', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)
	index.updateChapter(workId, 'ch0002', [
		{ id: 'p0001', text: '陈芸是沈复的妻子。' },
	])

	// Edit ch0001: 沈复 no longer appears there.
	index.updateChapter(workId, 'ch0001', [
		{ id: 'p0001', text: '余人不知其名。' },
	])
	const hits = index.search(workId, '沈复').hits
	expect(hits).toHaveLength(1)
	expect(hits[0].chapterId).toBe('ch0002')

	// Removing a chapter drops exactly its rows.
	index.removeChapter(workId, 'ch0002')
	expect(index.search(workId, '沈复').hits).toEqual([])
	expect(index.search(workId, '余人').hits).toHaveLength(1)

	index.removeWork(workId)
	expect(index.search(workId, '余人').hits).toEqual([])
})

test('importChapter reads stored chapter text and indexes by paragraph ids', async () => {
	using project = await fixture()
	await project.writeFile(
		projectFiles.chapterText('ch0001'),
		`${paragraphs.map((paragraph) => paragraph.text).join('\n\n')}\n`,
	)
	const index = new SourceIndex(project.database)
	await index.importChapter(project, workId, 'ch0001', [
		'p0001',
		'p0002',
		'p0003',
	])
	expect(index.search(workId, '明察秋毫').hits[0].paragraphId).toBe('p0002')
	expect(readChapterParagraphs('a\n\nb\n', ['p0001', 'p0002'])).toEqual([
		{ id: 'p0001', text: 'a' },
		{ id: 'p0002', text: 'b' },
	])
	// A chapter document whose paragraph count disagrees with the stored text
	// is corrupt project data: the index must surface it, not index empty
	// filler paragraphs.
	expect(() =>
		readChapterParagraphs('a\n\nb\n', ['p0001', 'p0002', 'p0003']),
	).toThrow(/2 paragraphs but the chapter document lists 3/)
	expect(readChapterParagraphs('', [])).toEqual([])
})

test('read returns the inclusive paragraph range in document order', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)

	const rows = index.read(workId, 'ch0001', 'p0001', 'p0002')
	expect(rows.map((row) => row.paragraphId)).toEqual(['p0001', 'p0002'])
	expect(rows[0].text).toBe(paragraphs[0].text)

	const single = index.read(workId, 'ch0001', 'p0003', 'p0003')
	expect(single).toHaveLength(1)

	expect(() => index.read(workId, 'ch0001', 'p0002', 'p0001')).toThrow(
		/out of order/,
	)
	expect(() => index.read(workId, 'ch0001', 'p0001', 'p0099')).toThrow(
		/not found/,
	)
})

test('search pages through the full ordered result with a cursor', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(
		workId,
		'ch0001',
		Array.from({ length: 7 }, (_, i) => ({
			id: `p${String(i + 1).padStart(4, '0')}`,
			text: `第${i + 1}段提到沈复的故事。`,
		})),
	)
	const first = index.search(workId, '沈复', { limit: 3 })
	expect(first.hits).toHaveLength(3)
	expect(first.cursor).toBeDefined()
	const second = index.search(workId, '沈复', {
		limit: 3,
		cursor: first.cursor,
	})
	expect(second.hits).toHaveLength(3)
	const third = index.search(workId, '沈复', {
		limit: 3,
		cursor: second.cursor,
	})
	expect(third.hits).toHaveLength(1)
	expect(third.cursor).toBeUndefined()
	const ids = new Set(
		[...first.hits, ...second.hits, ...third.hits].map(
			(hit) => hit.paragraphId,
		),
	)
	expect(ids.size).toBe(7)
	expect(() => index.search(workId, '沈复', { cursor: '!!' })).toThrow(
		'Invalid search cursor',
	)
})

test('short queries fall back to verbatim substring scan', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)

	const hits = index.search(workId, '沈')
	expect(hits.hits.map((hit) => hit.paragraphId)).toEqual(['p0001'])
	expect(index.search(workId, '不存在').hits).toEqual([])
})

test('occurrences counts paragraphs mentioning any of the names', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)

	expect(index.occurrences(workId, ['沈复'])).toBe(1)
	expect(index.occurrences(workId, ['沈复', '三白'])).toBe(1)
	expect(index.occurrences(workId, ['沈复', '秋毫'])).toBe(2)
	expect(index.occurrences(workId, ['不存在'])).toBe(0)
	expect(index.occurrences(workId, [])).toBe(0)
})

test('paragraphsMatchingAny ORs names inside the chapter filter with document rowids', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', paragraphs)
	index.updateChapter(workId, 'ch0002', english)

	const hits = index.paragraphsMatchingAny(
		workId,
		['沈复字', '明察秋毫', 'tower'],
		['ch0001'],
	)
	expect(
		hits.sort((a, b) => a.rowid - b.rowid).map((hit) => hit.paragraphId),
	).toEqual(['p0001', 'p0002'])
	// The trigram index folds latin case; callers filter for exact case.
	expect(
		index
			.paragraphsMatchingAny(workId, ['TOWER'], ['ch0002'])
			.map((hit) => hit.paragraphId)
			.sort(),
	).toEqual(['p0001', 'p0002'])
	expect(() =>
		index.paragraphsMatchingAny(workId, ['沈'], ['ch0001']),
	).toThrow()
	expect(index.paragraphsMatchingAny(workId, ['沈复字'], [])).toEqual([])
	expect(
		index.paragraphs(workId, ['ch0002']).map((row) => row.paragraphId),
	).toEqual(['p0001', 'p0002'])
})

test('snippets center on the first query token with ellipses', async () => {
	using project = await fixture()
	const index = new SourceIndex(project.database)
	index.updateChapter(workId, 'ch0001', [
		{
			id: 'p0001',
			text: `${'铺陈'.repeat(30)}沈复在此${'收尾'.repeat(30)}`,
		},
	])
	const hit = index.search(workId, '沈复').hits[0]
	expect(hit.snippet).toContain('沈复')
	expect(hit.snippet.startsWith('…')).toBe(true)
	expect(hit.snippet.endsWith('…')).toBe(true)
	expect(hit.snippet.length).toBeLessThan(hit.text.length)
})
