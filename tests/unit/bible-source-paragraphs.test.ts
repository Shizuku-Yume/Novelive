import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { readSourceParagraphs } from '../../packages/creator/src/bible/editing'
import { SourceIndex } from '../../packages/creator/src/domain/source'
import { Project } from '../../packages/creator/src/project'
import { ref, seed } from '../fixtures/project-schema/seed'
import { tempdir } from '../fixtures/tempdir'

/**
 * `bible.sourceParagraphs`：出处气泡的原文段读取——按输入顺序返回命中段
 * 加前后邻段文本，失效引用（章节不在作品里 / 段落不在索引里）静默跳过。
 * 索引行是导入时写入的 derived state，测试里用 SourceIndex 直接补写，
 * 与 Project.open 的 backfill 走的是同一条 updateChapter 路径。
 */

let directory: string
let project: Project

beforeEach(async () => {
	const parent = await tempdir('novelive-source-paragraphs-')
	directory = join(parent, 'project')
	await seed(directory)
	project = await Project.open(directory)
})
afterEach(async () => {
	project.close()
	await rm(dirname(directory), { recursive: true, force: true })
})

function indexParagraphs(
	chapterId: string,
	paragraphs: readonly { id: string; text: string }[],
) {
	new SourceIndex(project.database).updateChapter(
		ref.workId,
		chapterId,
		paragraphs,
	)
}

test('returns each ref in input order with neighbor text and chapter metadata', async () => {
	indexParagraphs(ref.chapterId, [
		{ id: 'p0001', text: '她推开了门。' },
		{ id: 'p0002', text: '风吹过空屋。' },
		{ id: 'p0003', text: '旅人停在门槛上。' },
	])

	const { paragraphs } = await readSourceParagraphs(project, {
		workId: ref.workId,
		refs: [
			{ chapterId: ref.chapterId, paragraphId: 'p0003' },
			{ chapterId: ref.chapterId, paragraphId: 'p0001' },
			{ chapterId: ref.chapterId, paragraphId: 'p0002' },
		],
	})

	expect(paragraphs).toHaveLength(3)
	// Input order is preserved, not document order.
	expect(paragraphs.map((row) => row.paragraphId)).toEqual([
		'p0003',
		'p0001',
		'p0002',
	])
	expect(paragraphs[0]).toMatchObject({
		chapterId: ref.chapterId,
		chapterIndex: 0,
		chapterTitle: '第一章',
		text: '旅人停在门槛上。',
		before: '风吹过空屋。',
		hasScript: false,
	})
	expect(paragraphs[0]).not.toHaveProperty('after')
	expect(paragraphs[1]).toMatchObject({
		text: '她推开了门。',
		after: '风吹过空屋。',
	})
	expect(paragraphs[1]).not.toHaveProperty('before')
	expect(paragraphs[2]).toMatchObject({
		before: '她推开了门。',
		after: '旅人停在门槛上。',
	})
})

test('hasScript reflects a written chapter script', async () => {
	await project.write(
		projectFiles.chapter({
			volumeId: ref.volumeId,
			workId: ref.workId,
			chapterId: ref.chapterId,
		}),
		{
			formatVersion,
			chapterId: ref.chapterId,
			title: '第一章',
			paragraphIds: ['p0001', 'p0002'],
			sceneIds: ['a1b2c3d4'],
			cg: [],
		},
	)
	indexParagraphs(ref.chapterId, [
		{ id: 'p0001', text: '她推开了门。' },
		{ id: 'p0002', text: '风吹过空屋。' },
	])

	const { paragraphs } = await readSourceParagraphs(project, {
		workId: ref.workId,
		refs: [{ chapterId: ref.chapterId, paragraphId: 'p0001' }],
	})
	expect(paragraphs[0].hasScript).toBe(true)
})

test('silently skips refs whose chapter or paragraph no longer exists', async () => {
	indexParagraphs(ref.chapterId, [
		{ id: 'p0001', text: '她推开了门。' },
		{ id: 'p0002', text: '风吹过空屋。' },
	])

	const { paragraphs } = await readSourceParagraphs(project, {
		workId: ref.workId,
		refs: [
			{ chapterId: 'ch-gone', paragraphId: 'p0001' },
			{ chapterId: ref.chapterId, paragraphId: 'p9999' },
			{ chapterId: ref.chapterId, paragraphId: 'p0002' },
		],
	})
	expect(paragraphs).toHaveLength(1)
	expect(paragraphs[0].paragraphId).toBe('p0002')
})
