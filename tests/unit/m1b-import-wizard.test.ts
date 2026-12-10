import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
	readSourceTool,
	searchSourceTool,
} from '../../packages/creator/src/chat/read-tools/source'
import {
	discardImportDraft,
	importFileProject,
	importTxtProject,
	omittedOriginalChapters,
	projectOmittedSections,
	readImportParagraphs,
	reviseTxtProject,
	validateLayout,
} from '../../packages/creator/src/import/wizard'
import { Project } from '../../packages/creator/src/project'
import { SourceIndex } from '../../packages/creator/src/source-index'
import {
	chapterRanges,
	deleteChapter,
	deleteChapters,
	mergeChapter,
	mergeVolume,
	renameChapter,
	splitChapter,
	splitChapterAt,
	startVolume,
} from '../../packages/ui/src/pages/import/layout'

const fixture = new URL(
	'../fixtures/source/txt/multivolume.txt',
	import.meta.url,
)
const temporary: string[] = []
afterEach(async () => {
	for (const directory of temporary.splice(0))
		await rm(directory, { recursive: true, force: true })
})
async function workspace() {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-wizard-'))
	temporary.push(directory)
	return directory
}
async function tree(root: string, dir = ''): Promise<Record<string, string>> {
	const files: Record<string, string> = {}
	for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
		const path = dir ? `${dir}/${entry.name}` : entry.name
		if (entry.isDirectory()) Object.assign(files, await tree(root, path))
		// import-wizard.json 的 reviewed 翻转是核对完成的合法产物（IMP-1），
		// 不属于章节/卷重写的对比范围。
		else if (
			!/^project\.db|import-report\.json|import-wizard\.json$/.test(entry.name)
		)
			files[path] = await readFile(join(root, path), 'utf8')
	}
	return files
}
const json = async (root: string, path: string) =>
	JSON.parse(await readFile(join(root, path), 'utf8'))

test('ambiguous bytes return encoding candidates without creating a project', async () => {
	const dir = await workspace()
	const source = join(dir, 'ambiguous.txt')
	await writeFile(source, Buffer.from('a4a4', 'hex'))
	const options = {
		sourcePath: source,
		folder: dir,
		title: '中',
	}
	const result = await importTxtProject(options)
	expect(result.status).toBe('encoding')
	expect(await readdir(dir)).toEqual(['ambiguous.txt'])
	const ready = await importTxtProject({ ...options, encoding: 'big5' })
	expect(ready.status).toBe('ready')
	if (ready.status !== 'ready') return
	expect(ready.encoding).toBe('big5')
	expect(
		await readFile(
			join(ready.projectDir, 'source/chapters/ch0001.txt'),
			'utf8',
		),
	).toBe('中\n')
})

test('the suggested layout reproduces the M1a import exactly', async () => {
	const dir = await workspace()
	const view = await importTxtProject({
		sourcePath: fixture.pathname,
		folder: dir,
		title: '风',
	})
	if (view.status !== 'ready') throw new Error('expected a project')
	expect(view.paragraphs).toBe(7)
	expect(view.layout).toEqual(view.suggested)
	expect(view.layout.volumes).toEqual([
		{ title: '前言', start: 0 },
		{ title: '第一卷 风起', start: 1 },
		{ title: '第二卷 风止', start: 4 },
	])
	const before = await tree(view.projectDir)
	await reviseTxtProject(view.projectDir, view.layout)
	expect(await tree(view.projectDir)).toEqual(before)
})

test('merging volumes releases exactly the dropped works', async () => {
	const dir = await workspace()
	const view = await importTxtProject({
		sourcePath: fixture.pathname,
		folder: dir,
		title: '风',
	})
	if (view.status !== 'ready') throw new Error('expected a project')
	expect(view.workIds).toHaveLength(3)
	const released: string[][] = []
	const merged = await reviseTxtProject(
		view.projectDir,
		mergeVolume(view.layout, 2),
		undefined,
		async (workIds) => {
			released.push(workIds)
		},
	)
	if (merged.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(merged.workIds).toEqual(view.workIds.slice(0, 2))
	expect(released).toEqual([view.workIds.slice(2)])
})

test('revisions rewrite chapters, volumes, settings and findings', async () => {
	const dir = await workspace()
	const image = join(dir, 'ref.PNG')
	await writeFile(image, 'not-decoded')
	const source = join(dir, 'fuzzy.txt')
	await writeFile(
		source,
		`${await readFile(fixture, 'utf8')}\nChapter One 余波\n`,
	)
	const view = await importTxtProject({
		sourcePath: source,
		folder: dir,
		title: '风',
	})
	if (view.status !== 'ready') throw new Error('expected a project')
	// 视觉想法（task 09）：上传只在核对时经 import.revise 落盘，
	// 复制进 visual-NN 命名空间并按序命名。
	const ideaView = await reviseTxtProject(
		view.projectDir,
		view.layout,
		undefined,
		undefined,
		undefined,
		{ references: [image] },
	)
	if (ideaView.status !== 'ready') throw new Error('expected a ready wizard')
	expect(ideaView.visualIdea.references).toEqual([
		'source/references/visual-01.png',
	])
	expect(view.findings).toEqual([
		{ paragraph: 7, note: '疑似标题，保留在正文待核对：Chapter One 余波' },
	])
	expect(view.layout.autoFinalize).toBe(false)
	let layout = renameChapter(ideaView.layout, 1, '序章 门')
	layout = splitChapter(layout, 2, ideaView.paragraphs)
	layout = mergeChapter(layout, 6)
	layout = mergeVolume(layout, 1)
	layout = startVolume(layout, 1)
	layout = {
		...layout,
		title: '风 修订',
		autoFinalize: true,
		volumes: layout.volumes.map((volume, i) => ({
			...volume,
			title: ['上卷', '风起', '第二卷 风止'][i],
		})),
	}
	const revised = await reviseTxtProject(view.projectDir, layout)
	if (revised.status !== 'ready') throw new Error('Expected a ready wizard')
	expect(revised.layout).toEqual(layout)
	expect(revised.workId).toBe(view.workId)
	const root = view.projectDir
	const series = await json(root, 'series.json')
	expect(series).toMatchObject({
		title: '风 修订',
		volumeIds: ['v0001', 'v0002', 'v0003'],
	})
	const chapters: [string, string, string][] = []
	for (const volumeId of series.volumeIds) {
		const volume = await json(root, `volumes/${volumeId}/volume.json`)
		const work = await json(
			root,
			`volumes/${volumeId}/works/${volume.workIds[0]}/work.json`,
		)
		expect(work.title).toBe('风 修订')
		expect(work.settings.autoFinalize).toBe(true)
		for (const chapterId of work.chapterIds) {
			const chapter = await json(
				root,
				`volumes/${volumeId}/works/${volume.workIds[0]}/chapters/${chapterId}/chapter.json`,
			)
			chapters.push([
				volume.title,
				chapter.title,
				await readFile(join(root, `source/chapters/${chapterId}.txt`), 'utf8'),
			])
		}
	}
	expect(chapters).toEqual([
		['上卷', '前言', '合成前言：风从山上来。\n'],
		['风起', '序章 门', '她推开了门。\n'],
		['风起', '第一章 归来', '她说：“我们回家。”\n'],
		['风起', '第一章 归来（续）', '风吹过山林。\n'],
		['风起', '第二章 远方', '他站在门外。\n'],
		['第二卷 风止', '楔子', '天亮了。\n\n他们再次相见。\n\nChapter One 余波\n'],
	])
	expect(
		await readFile(join(root, 'source/chapters/ch0003.notes.txt'), 'utf8'),
	).toContain('www.example.com')
	const report = await json(root, 'source/import-report.json')
	const ids = chapters.map((_, i) => `ch${String(i + 1).padStart(4, '0')}`)
	expect(report.check.title).toBe('风 修订')
	expect(report.check.chapterFindings).toEqual([
		{
			chapterId: ids[5],
			note: 'fuzzy-heading: 疑似标题，保留在正文待核对 (line 27: Chapter One 余波)',
		},
	])
	expect(await readdir(join(root, 'volumes'))).toEqual([
		'v0001',
		'v0002',
		'v0003',
	])
})

test('a finding follows its paragraph into a split chapter', async () => {
	const dir = await workspace()
	const source = join(dir, 'fuzzy.txt')
	await writeFile(
		source,
		`${await readFile(fixture, 'utf8')}\nChapter One 余波\n`,
	)
	const view = await importTxtProject({
		sourcePath: source,
		folder: dir,
		title: '风',
	})
	if (view.status !== 'ready') throw new Error('expected a project')
	await reviseTxtProject(
		view.projectDir,
		splitChapter(view.layout, 5, view.paragraphs),
	)
	const report = await json(view.projectDir, 'source/import-report.json')
	expect(
		report.check.chapterFindings.map((f: { chapterId: string }) => f.chapterId),
	).toEqual(['ch0007'])
	expect(await readdir(view.projectDir)).not.toContain('volumes.previous')
})

test('invalid layouts are rejected', () => {
	const base = {
		title: '风',
		language: 'zh-CN',
		autoFinalize: false,
		confirmFirstChapter: true,
		chapters: [
			{ title: '一', start: 0 },
			{ title: '二', start: 2 },
		],
		volumes: [{ title: '卷', start: 0 }],
	}
	expect(() => validateLayout(base, 3)).not.toThrow()
	// Deleting chapter 0 is valid: remaining chapters may start after paragraph 0.
	expect(() =>
		validateLayout(
			{ ...base, chapters: [{ title: '一', start: 1, end: 3 }] },
			3,
		),
	).not.toThrow()
	expect(() => validateLayout({ ...base, chapters: [] }, 3)).toThrow()
	expect(() => validateLayout(base, 1)).toThrow()
	expect(() =>
		validateLayout(
			{ ...base, volumes: [...base.volumes, { title: '卷', start: 0 }] },
			3,
		),
	).toThrow()
	expect(() => validateLayout({ ...base, title: ' ' }, 3)).toThrow()
})

test('multi-file import, chapter deletion, exact paragraph split, readParagraphs, and draft discard', async () => {
	const dir = await workspace()
	const file1 = join(dir, 'vol1.txt')
	const file2 = join(dir, 'vol2.txt')
	await writeFile(
		file1,
		'封面\n作者名\n\n第一章 开始\n第一段正文。\n\n第二段正文。\n\n第三段正文。\n',
	)
	await writeFile(file2, '第二章 续篇\n续篇第一段正文。\n')
	const view = await importFileProject({
		sourcePath: file1,
		sourcePaths: [file1, file2],
		folder: dir,
		title: '多文件合集',
		language: 'ja',
		encoding: 'utf-8',
	})
	if (view.status !== 'ready') throw new Error('expected ready wizard')
	expect(view.layout.language).toBe('ja')
	expect(view.layout.volumes.map((v) => v.title)).toEqual(['vol1', 'vol2'])
	expect(view.layout.chapters).toHaveLength(3)
	// Read chapter 1 paragraphs for the text content viewer
	const ch1Ranges = chapterRanges(view.layout, 1, view.paragraphs)
	const preview = await readImportParagraphs(view.projectDir, ch1Ranges)
	expect(preview.paragraphs.map((p) => p.text)).toEqual([
		'第一段正文。',
		'第二段正文。',
		'第三段正文。',
	])
	// Split chapter 1 exactly after paragraph 1, then delete junk chapter 0 ("封面")
	let edited = splitChapterAt(view.layout, 1, 1, view.paragraphs)
	edited = deleteChapter(edited, 0, view.paragraphs)
	const revised = await reviseTxtProject(view.projectDir, edited)
	if (revised.status !== 'ready') throw new Error('expected ready revised')
	expect(revised.layout.chapters.map((c) => c.title)).toEqual([
		'第一章 开始',
		'第一章 开始（续）',
		'第二章 续篇',
	])
	expect(
		await readFile(join(view.projectDir, 'source/chapters/ch0001.txt'), 'utf8'),
	).toBe('第一段正文。\n')
	expect(
		await readFile(join(view.projectDir, 'source/chapters/ch0002.txt'), 'utf8'),
	).toBe('第二段正文。\n\n第三段正文。\n')
	// Reviewed project cannot be discarded
	expect(await discardImportDraft(view.projectDir)).toEqual({
		discarded: false,
	})
	// Unreviewed draft project CAN be discarded cleanly
	const draft = await importFileProject({
		sourcePath: file1,
		folder: dir,
		title: '临时草稿',
		encoding: 'utf-8',
	})
	if (draft.status !== 'ready') throw new Error('expected ready draft')
	expect(await discardImportDraft(draft.projectDir)).toEqual({
		discarded: true,
	})
	expect(await readdir(dir)).not.toContain('临时草稿')
})

test('deleteChapters batch-deletes across volumes, drops empty volumes, preserves bounds, and refuses deleting all', () => {
	const base = {
		title: '多卷测试',
		language: 'zh-CN',
		autoFinalize: false,
		confirmFirstChapter: true,
		chapters: [
			{ title: '封面', start: 0 },
			{ title: '简介', start: 2 },
			{ title: '第一章', start: 5 },
			{ title: '第二章', start: 10 },
			{ title: '彩页', start: 15 },
			{ title: '第三章', start: 18 },
		],
		volumes: [
			{ title: '前言', start: 0 },
			{ title: '第一卷', start: 2 },
			{ title: '第二卷', start: 4 },
		],
	}
	// Deleting all chapters is a no-op
	expect(deleteChapters(base, [0, 1, 2, 3, 4, 5], 25)).toBe(base)
	// Delete entire first volume (0, 1) + junk chapter 4 ("彩页") in volume 3
	const pruned = deleteChapters(base, [0, 1, 4], 25)
	expect(pruned.chapters).toEqual([
		{ title: '第一章', start: 5, end: 10 },
		{ title: '第二章', start: 10, end: 15 },
		{ title: '第三章', start: 18, end: 25 },
	])
	expect(pruned.volumes).toEqual([
		{ title: '第一卷', start: 0 },
		{ title: '第二卷', start: 2 },
	])
	expect(() => validateLayout(pruned, 25)).not.toThrow()
})

test('deleting chapters/volumes keeps full original text indexed and readable by Agents', async () => {
	const dir = await workspace()
	const file = join(dir, 'novel-with-profiles.txt')
	await writeFile(
		file,
		[
			'人物设定',
			'菜月昴：身穿黑橙运动服的少年，拥有死亡回归能力。',
			'爱蜜莉雅：银发紫瞳的半精灵少女。',
			'',
			'第一章 异世界开始',
			'走出便利店后，眼前是陌生的石板街道。',
		].join('\n'),
	)
	const view = await importFileProject({
		sourcePath: file,
		folder: dir,
		title: '保留原文测试',
		encoding: 'utf-8',
	})
	if (view.status !== 'ready') throw new Error('expected ready wizard')
	expect(view.layout.chapters).toHaveLength(2)
	// Delete the character-profile intro chapter so it won't appear as Chapter 1 in playable arrangement
	const edited = deleteChapter(view.layout, 0, view.paragraphs)
	const revised = await reviseTxtProject(view.projectDir, edited)
	if (revised.status !== 'ready') throw new Error('expected ready revised')
	expect(revised.layout.chapters.map((c) => c.title)).toEqual([
		'第一章 异世界开始',
	])
	// Full original text omitted from display is still preserved for preparation & Agents
	using project = await Project.open(view.projectDir)
	const omitted = await projectOmittedSections(project)
	expect(omitted).toHaveLength(1)
	expect(omitted[0].id).toBe('orig0001')
	expect(omitted[0].paragraphs.join('\n')).toContain('银发紫瞳的半精灵少女')
	expect(
		omittedOriginalChapters(
			{
				volumes: [
					{
						volumeId: 'v0001',
						title: 'v1',
						chapters: [
							{
								chapterId: 'ch0001',
								title: '人物设定',
								line: 1,
								paragraphs: [{ id: 'p0001', text: '爱蜜莉雅' }],
								notes: [],
							},
							{
								chapterId: 'ch0002',
								title: '第一章',
								line: 2,
								paragraphs: [{ id: 'p0001', text: '正文' }],
								notes: [],
							},
						],
					},
				],
				findings: [],
			},
			{ chapters: [{ start: 1, end: 2 }], volumes: [{ start: 0 }] },
		),
	).toEqual([
		{
			id: 'orig0001',
			title: '人物设定',
			paragraphs: ['爱蜜莉雅'],
			volumeIndex: 0,
		},
	])
	const workId = revised.workIds[0]
	const sourceIndex = new SourceIndex(project.database)
	const hits = sourceIndex.search(workId, '银发紫瞳')
	expect(hits.hits).toHaveLength(1)
	expect(hits.hits[0].chapterId).toBe('orig0001')
	// Novelive Agent chat search_source & read_source both work over omitted orig0001
	const readToolsOpts = {
		project,
		workId,
		volumeId: 'v0001',
		sourceIndex,
		bible: {} as never,
	}
	const searchRes = await searchSourceTool(readToolsOpts).execute(
		'call-1',
		{ query: '黑橙运动服' },
		undefined,
	)
	const searchText =
		searchRes.content[0].type === 'text' ? searchRes.content[0].text : ''
	expect(searchText).toContain('orig0001')
	const readRes = await readSourceTool(readToolsOpts).execute(
		'call-2',
		{ chapterId: 'orig0001', from: 'p0001', to: 'p0003' },
		undefined,
	)
	const readText =
		readRes.content[0].type === 'text' ? readRes.content[0].text : ''
	expect(readText).toContain('银发紫瞳的半精灵少女')
})
