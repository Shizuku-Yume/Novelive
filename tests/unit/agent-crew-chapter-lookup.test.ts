import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, expect, it } from 'vitest'
import { createScriptSearchTool } from '../../packages/creator/src/crew/tools/script-search'
import { createSourceSearchTool } from '../../packages/creator/src/crew/tools/source/search'
import {
	indexImportedSource,
	remap,
	SourceIndex,
} from '../../packages/creator/src/domain/source'
import { makeProject, volumeId } from '../fixtures/crew-decisions'
import { workA as workId } from '../fixtures/work-packages/series'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close()
})

const earlier = 'ch-4'
const excluded = 'ch-3'
const throughChapterId = 'ch-2'
const future = 'ch-1'
const query = '蓝灯笼'
const sceneId = '12345678'
const bounded = { query, throughChapterId }

async function book() {
	const root = await mkdtemp(join(tmpdir(), 'nl-lookup-'))
	const project = await makeProject(join(root, 'book'), workId, 4)
	cleanup.push(async () => {
		project.close()
		await rm(root, { recursive: true, force: true })
	})
	const chapters = [
		[future, ['蓝灯笼最终熄灭，后文秘密只有到最后一刻才会揭晓。']],
		[excluded, ['蓝灯笼排除页']],
		[earlier, Array.from({ length: 102 }, (_, i) => `蓝灯笼初见${i}`)],
		[throughChapterId, ['蓝灯笼重逢', '蓝灯笼删段', '蓝灯笼再会']],
	] as const
	const indexed = chapters.map(([chapterId, texts]) => ({
		chapterId,
		title: chapterId,
		paragraphs: texts.map((text, i) => ({
			id: `p${String(i + 1).padStart(4, '0')}`,
			text,
		})),
	}))
	indexImportedSource(project.database, [
		{ workId, volumeId, chapters: indexed },
	])
	const positions = indexed.map(({ chapterId, title, paragraphs }, i) => ({
		workId,
		volumeId,
		chapterId,
		chapterTitle: title,
		chapterSeq: i + 1,
		paragraphs: paragraphs
			.filter(({ text }) => !text.includes('删段'))
			.map(({ id }) => ({
				id,
				anchorId: Number(
					project.database
						.prepare(
							'SELECT anchor_id FROM source_location WHERE work_id=? AND chapter_id=? AND paragraph_id=?',
						)
						.get(workId, chapterId, id)?.anchor_id,
				),
			})),
	}))
	project.database.exec('BEGIN')
	remap(project.database, [workId], positions)
	project.database.exec('COMMIT')
	for (const { chapterId, paragraphs } of indexed) {
		project.database
			.prepare(
				'UPDATE chapter SET seq=?,participates_in_adaptation=? WHERE work_id=? AND chapter_id=?',
			)
			.run(
				[earlier, excluded, throughChapterId, future].indexOf(chapterId) + 1,
				Number(chapterId !== excluded),
				workId,
				chapterId,
			)
		const ref = { workId, volumeId, chapterId }
		const doc = projectFiles.chapter(ref)
		await project.write(doc, {
			...(await project.read(doc)),
			paragraphIds: paragraphs.map((p) => p.id),
		})
		await project.writeFile(
			projectFiles.chapterText(chapterId),
			paragraphs.map((p) => p.text).join('\n\n'),
		)
		const lines = paragraphs.flatMap(({ text }, i) =>
			text.includes('删段')
				? []
				: [`lin: ${text} #${(i + 1).toString(16).padStart(4, '0')}`],
		)
		await project.writeFile(
			projectFiles.scene(ref, sceneId),
			`scene 庭院\nsource p0001-${paragraphs.at(-1)?.id}\n\n${lines.join('\n')}\n`,
		)
	}
	const ctx = {
		project,
		workId,
		volumeId,
		role: 'writer' as const,
		sessionId: 'lookup',
	}
	return {
		project,
		source: createSourceSearchTool({
			...ctx,
			sourceIndex: new SourceIndex(project.database),
		}),
		disk: createSourceSearchTool(ctx),
		script: createScriptSearchTool(ctx),
	}
}

it('原文：按现行章序在分页前排序，索引和无索引都跳过排除章、已移除段并保留原段引用', async () => {
	const { source, disk } = await book()
	for (const tool of [source, disk]) {
		const first = await tool.execute('first', { ...bounded, limit: 2 })
		expect(first.details?.hits).toMatchObject(
			['p0001', 'p0003'].map((paragraphId) => ({
				chapterId: throughChapterId,
				paragraphId,
				citation: {
					anchors: [
						{
							originalChapterId: throughChapterId,
							originalParagraphId: paragraphId,
						},
					],
				},
			})),
		)
		expect(first.content).toMatchObject([
			{ text: expect.stringContaining('[ch-2/p0003] 蓝灯笼再会') },
		])
		let cursor = first.details?.nextCursor
		const seen: string[] = []
		for (let page = 0; cursor && page < 5; page++) {
			const result = await tool.execute('next', {
				...bounded,
				limit: 30,
				cursor,
			})
			for (const hit of result.details?.hits ?? [])
				seen.push(`${hit.chapterId}/${hit.paragraphId}`)
			cursor = result.details?.nextCursor
		}
		expect(cursor).toBeUndefined()
		expect(new Set(seen)).toEqual(
			new Set(
				Array.from(
					{ length: 102 },
					(_, i) => `${earlier}/p${String(i + 1).padStart(4, '0')}`,
				),
			),
		)
		expect(seen).toHaveLength(102)
	}
})

it('剧本：最近章优先，翻页保留场句定位，分人合计只统计范围内所有页', async () => {
	const { script } = await book()
	const first = await script.execute('first', {
		...bounded,
		limit: 2,
		spokenOnly: true,
	})
	expect(first.details).toMatchObject({
		total: 104,
		hits: ['0001', '0003'].map((lineId) => ({
			chapterId: throughChapterId,
			sceneId,
			lineId,
		})),
	})
	expect(JSON.stringify(first.content)).toContain('（lin）104')
	expect(JSON.stringify(first.content)).toContain('蓝灯笼再会 #0003')
	const next = await script.execute('next', {
		...bounded,
		spokenOnly: true,
		cursor: first.details?.nextCursor,
	})
	expect(next.details?.hits[0]).toMatchObject({
		chapterId: earlier,
		lineId: '0001',
	})
	const last = await script.execute('last', {
		...bounded,
		spokenOnly: true,
		cursor: next.details?.nextCursor,
	})
	expect(last.details?.hits).toHaveLength(22)
	expect(last.details?.hits.at(-1)?.text).toContain('初见101')
	expect(last.details?.nextCursor).toBeUndefined()
})

it('截止章和指定章节取交集；查无匹配不举后文示例、不改查别章，错误条件明确报错', async () => {
	const { source, script, disk } = await book()
	for (const tool of [source, script, disk]) {
		const mixed = await tool.execute('mixed', {
			...bounded,
			chapterIds: [future, excluded, earlier],
			limit: 1,
		})
		expect(mixed.details?.hits).toMatchObject([{ chapterId: earlier }])
		for (const needle of ['最终', '排除页', '删段', '初见']) {
			const miss = await tool.execute('miss', {
				query: needle,
				throughChapterId,
				chapterIds: [throughChapterId, future],
			})
			expect(miss.isError).not.toBe(true)
			expect(miss.details?.hits).toEqual([])
			expect(JSON.stringify(miss)).not.toMatch(/后文秘密|在其他章|原文的写法/)
		}
		for (const invalid of [
			{ throughChapterId: 'unknown' },
			{ chapterIds: [earlier, 'unknown'] },
			{ chapterIds: [] },
			{ chapterIds: [future] },
			{ chapterIds: [excluded] },
			{ cursor: '!' },
		]) {
			const result = await tool.execute('bad', { ...bounded, ...invalid })
			expect(result.isError).toBe(true)
			expect(result.details?.errorMessage).toMatch(
				/throughChapterId|chapterIds|cursor/,
			)
		}
	}
	for (const tool of [source, script]) {
		const all = await tool.execute('all', { query: '最终' })
		expect(all.details?.hits).toMatchObject([{ chapterId: future }])
		const elsewhere = await tool.execute('legacy', {
			query: '最终',
			chapterIds: [earlier],
		})
		expect(JSON.stringify(elsewhere.content)).toContain('在其他章找到了')
	}
})

it('剧本统计与展示遵循当时的化名，两种独白句式和未署化名的句子都不暴露后文身份', async () => {
	const { project, script } = await book()
	await project.write(
		projectFiles.character({ level: 'work', workId, volumeId }, 'masked'),
		{
			formatVersion,
			entries: [
				{
					id: 'masked',
					name: '沈砚',
					status: 'confirmed',
					aliases: [],
					firstSeenChapter: earlier,
					revealedChapter: future,
				},
			],
		},
	)
	await project.writeFile(
		projectFiles.scene(
			{ volumeId, workId, chapterId: throughChapterId },
			sceneId,
		),
		'scene 门外\nsource p0001-p0003\n\nmasked (inner) as 蒙面人: 钥匙在这里。 #1234\nmasked as 蒙面人 (inner): 钥匙交给他。 #abcd\nmasked: 钥匙呢？ #0003\n',
	)
	const early = await script.execute('early', {
		query: '钥匙',
		throughChapterId,
	})
	expect(JSON.stringify(early)).not.toContain('沈砚')
	expect(JSON.stringify(early.content)).toContain('蒙面人（masked）3')
	expect(early.details?.hits.map((h) => h.shown)).toEqual([
		'蒙面人（独白）：钥匙在这里。',
		'蒙面人（独白）：钥匙交给他。',
		'角色：钥匙呢？',
	])
	const late = await script.execute('late', {
		query: '钥匙呢',
		chapterIds: [throughChapterId],
		throughChapterId: future,
	})
	expect(late.details?.hits[0].shown).toBe('沈砚：钥匙呢？')
})

it('无锚点旧工程按磁盘段号取回，截止范围内可续页', async () => {
	const { project, disk } = await book()
	project.database.exec('DELETE FROM source_location')
	const first = await disk.execute('first', { ...bounded, limit: 1 })
	expect(first.details?.hits).toMatchObject([
		{ chapterId: throughChapterId, paragraphId: 'p0001' },
	])
	const next = await disk.execute('next', {
		...bounded,
		limit: 1,
		cursor: first.details?.nextCursor,
	})
	expect(next.details?.hits).toMatchObject([
		{ chapterId: throughChapterId, paragraphId: 'p0002' },
	])
	expect(next.details?.hits?.[0]?.citation).toBeUndefined()
})
