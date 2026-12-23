import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '../../../packages/creator/src/contract'
import { createTestCipher } from '../../fixtures/test-cipher'

async function hostTest(run: (ctx: ReturnType<typeof setup>) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'nl-k7-'))
	const host = setup(root)
	try {
		await run(host)
	} finally {
		await host.host.shutdown()
		await rm(root, { recursive: true, force: true })
	}
}
function setup(root: string) {
	const dataDir = join(root, 'app')
	const host = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const events: EventEnvelope['event'][] = []
	host.attachEventSink((frame) => {
		if (frame.type === 'event') events.push(frame.envelope.event)
	})
	const call = <K extends Command>(
		name: K,
		input: CommandInput<K>,
		signal = new AbortController().signal,
	) => host.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	async function create(title = '庭院') {
		const sourcePath = join(root, title + '.txt')
		await writeFile(
			sourcePath,
			'第一章 雨夜\n\n灯下，雨声渐远。\n\n第二章 石桥\n\n风吹过庭院。',
		)
		const book = await call('import.file', {
			sourcePath,
			title,
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		return book
	}
	return { root, host, call, create, events, dataDir }
}

import { fileURLToPath } from 'node:url'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { replaceAssetWithLocalUpload } from '../../../packages/creator/src/domain/assets'
import { resolveInheritedBible } from '../../../packages/creator/src/domain/bible'
import { initialOutfits } from '../../../packages/creator/src/domain/gates'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	carryEarlierVolumes,
	earlierDigests,
} from '../../../packages/creator/src/domain/series'
import { createStyleLibraryStore } from '../../../packages/creator/src/style-library'
import { crewHarness, readyOutline } from '../../fixtures/crew-decisions'
import {
	documentXml,
	paragraph,
	syntheticDocx,
} from '../../fixtures/source/docx/synthetic'
import { journeyEpub } from '../../fixtures/source/polish-journey'
import { picture } from '../../fixtures/v8-k6'

const pdf = (name: string) =>
	fileURLToPath(
		new URL('../../fixtures/source/pdf/' + name + '.pdf', import.meta.url),
	)
const body = '第一章 雨夜\n\n灯下，雨声渐远。'
async function epub() {
	return syntheticDocx({
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>海边</dc:title><dc:creator>云</dc:creator><dc:language>zh-CN</dc:language></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="body"/></spine></package>',
		'body.xhtml':
			'<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 海边</h1><p>灯下，雨声渐远。</p></body></html>',
	})
}
it('C05 / S11 / S12 / R:598 五格式真实解析、作者与总量；扫描 PDF 和多候选编码不建档', () =>
	hostTest(async ({ root, call }) => {
		const rows = [
			['txt', body, 'txt', null, 0],
			[
				'md',
				'---\ntitle: 庭院\nauthor: 雨\nlang: ja\n---\n# 雨夜\n正文。',
				'markdown',
				'雨',
				0,
			],
			[
				'docx',
				await syntheticDocx({
					'word/document.xml': documentXml(paragraph('灯下，雨声渐远。')),
					'docProps/core.xml':
						'<props xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>庭院</dc:title><dc:creator>樱</dc:creator></props>',
				}),
				'docx',
				'樱',
				0,
			],
			['pdf', await readFile(pdf('sparse-folios')), 'pdf', null, 0],
			['epub', await epub(), 'epub', '云', 0],
			['epub', await journeyEpub(), 'epub', null, 2],
		] as const
		for (const [
			index,
			[ext, bytes, format, author, imageCount],
		] of rows.entries()) {
			const sourcePath = join(root, '源' + index + '.' + ext)
			await writeFile(sourcePath, bytes)
			const inspected = await call('import.inspect', { sourcePath })
			if (inspected.status !== 'ready')
				throw new Error(JSON.stringify(inspected))
			expect(inspected).toMatchObject({
				format,
				author,
				imageCount,
				encoding: expect.any(String),
				confidence: expect.any(Number),
				language: expect.any(String),
			})
			expect(inspected.title).toBeTruthy()
			expect(inspected.preview).not.toBe('')
			expect(inspected.chapterCount).toBe(
				inspected.volumes.flatMap((v) => v.chapters).length,
			)
			expect(inspected.parseRef).toMatch(/^[a-f0-9]{64}$/)
			expect(inspected).not.toHaveProperty('cover')
			expect(inspected).not.toHaveProperty('wordCount')
			if (ext === 'txt')
				expect(inspected.candidates[0]).toMatchObject({
					encoding: 'utf-8',
					confidence: 1,
				})
			if (ext === 'md') expect(inspected.language).toBe('ja')
			expect((await call('library.list', {})).works).toHaveLength(0)
			await rm(sourcePath)
			const built = await call('import.file', {
				parseRef: inspected.parseRef,
				title: '识别' + index,
				folder: root,
			})
			if (built.status !== 'ready') throw new Error(JSON.stringify(built))
			expect(built.illustrations).toHaveLength(imageCount)
			expect(built.layout.chapters).toHaveLength(inspected.chapterCount)
			expect(
				await call('import.discard', { projectDir: built.projectDir }),
			).toEqual({ discarded: true })
			expect(
				await call('import.discardParse', { parseRef: inspected.parseRef }),
			).toEqual({ discarded: true })
			await expect(
				call('import.file', {
					parseRef: inspected.parseRef,
					title: '清理后',
					folder: root,
				}),
			).rejects.toMatchObject({ code: 'not_found' })
		}
		expect(
			await call('import.inspect', { sourcePath: pdf('image-only') }),
		).toEqual({
			status: 'unsupported',
			format: 'pdf',
			reason: 'no_extractable_text',
		})
		const sourcePath = join(root, '双解.txt')
		await writeFile(sourcePath, Buffer.from('a4a4', 'hex'))
		const ambiguous = await call('import.inspect', { sourcePath })
		if (ambiguous.status !== 'encoding') throw new Error('应返回编码候选')
		expect(ambiguous.candidates.length).toBeGreaterThan(1)
		expect(
			ambiguous.candidates.reduce((n, c) => n + c.confidence, 0),
		).toBeCloseTo(1)
		expect((await call('library.list', {})).works).toHaveLength(0)
	}))
it('R:597 / R:598 / R:601 / C03 / C06 / C07 / S11 原文排序、取消和重开续办、画风参考，加入指定顺位不改变已有身份', () =>
	hostTest(async ({ root, call, host, dataDir }) => {
		const sample = await picture('steelblue')
		const styleStore = createStyleLibraryStore(join(dataDir, 'styles'))
		const style = await styleStore.create({
			name: '夏日',
			userDescription: '浅蓝光',
			adopted: [{ bytes: sample, assetType: 'cg' }],
		})
		const confirmed = style.references.find(
			(ref) => ref.sampleStatus === 'confirmed',
		)
		if (!confirmed) throw new Error('缺少已确认样本')
		const expectedSample = await readFile(
			styleStore.referenceFilePath(style.id, confirmed.file),
		)
		const [a, b, c] = ['冬', '夏', '秋'].map((name) =>
			join(root, name + '.txt'),
		)
		for (const path of [a, b, c]) await writeFile(path, body)
		const parsed = await call('import.inspect', {
			sourcePath: b,
			sourcePaths: [b, a],
			encoding: 'utf-8',
		})
		if (parsed.status !== 'ready') throw new Error('无法识别多文件')
		expect(parsed.files.map((f) => f.sourcePath)).toEqual([b, a])
		expect(parsed.chapterCount).toBe(2)
		const ideaPath = fileURLToPath(
			new URL(
				'../../fixtures/source/epub/synthetic/character.png',
				import.meta.url,
			),
		)
		const input = {
			folder: root,
			title: '四季',
			seriesId: 'seasons',
			parseRef: parsed.parseRef,
			participatesInAdaptation: false,
			creation: { adaptation: 'condensed', outputResolution: '4K' },
			visualIdea: {
				styleId: style.id,
				extraStyleText: '清透',
				references: [ideaPath],
			},
		} as const
		const controller = new AbortController()
		const stages: string[] = []
		host.attachEventSink((frame) => {
			if (
				frame.type === 'event' &&
				frame.envelope.event.type === 'import.progress'
			) {
				const stage = frame.envelope.event.payload.stage
				stages.push(stage)
				if (stage === 'copy') controller.abort()
			}
		})
		const build = {
			...input,
			visualIdea: { ...input.visualIdea, references: [ideaPath] },
		}
		await expect(
			call('import.file', build, controller.signal),
		).rejects.toMatchObject({ code: 'cancelled' })
		expect(stages).toEqual(['read', 'parse', 'build', 'copy'])
		expect(await readdir(root)).not.toContain('四季')
		await rm(a)
		await rm(b)
		await host.shutdown()
		const resumed = setup(root)
		try {
			const book = await resumed.call('import.file', build)
			if (book.status !== 'ready') throw new Error(JSON.stringify(book))
			const { workId, projectDir } = book
			expect(book.workIds).toHaveLength(2)
			expect(book.visualIdea.references).toHaveLength(1)
			expect(
				await readFile(join(projectDir, book.visualIdea.references[0])),
			).toEqual(await readFile(ideaPath))
			expect(await resumed.call('import.resume', { projectDir })).toMatchObject(
				{ workIds: book.workIds, visualIdea: book.visualIdea },
			)
			expect(await resumed.call('workSettings.get', { workId })).toMatchObject({
				settings: { adaptation: 'condensed', outputResolution: '4K' },
			})
			expect(
				(await resumed.call('workflow.outline.get', { workId })).chapters.every(
					(ch) => !ch.participatesInAdaptation,
				),
			).toBe(true)
			async function assertStyle(workId: string) {
				const selected = await resumed.call('styleLibrary.workReference', {
					workId,
				})
				expect(selected.description).toBe('浅蓝光')
				expect(selected.samples.map(({ assetType }) => assetType)).toEqual([
					'cg',
				])
				expect(
					await readFile(join(projectDir, selected.samples[0].contentRef.path)),
				).toEqual(expectedSample)
			}
			await assertStyle(workId)
			const revised = await resumed.call('import.revise', {
				projectDir,
				layout: book.layout,
				selectedIllustrations: book.selectedIllustrations,
				visualIdea: book.visualIdea,
			})
			expect(revised.status).toBe('ready')
			await assertStyle(workId)
			const target = await resumed.call('import.target', { projectDir })
			expect(target.seriesId).toBe('seasons')
			const joined = await resumed.call('import.file', {
				sourcePath: c,
				title: '秋',
				folder: root,
				encoding: 'utf-8',
				join: { projectDir, seriesId: target.seriesId },
				readingOrder: 2,
				visualIdea: { styleId: style.id, references: [] },
			})
			if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
			await assertStyle(joined.workId)
			const series = await resumed.call('crew.series', { workId })
			expect(series.volumes.map((v) => v.works.map((w) => w.workId))).toEqual([
				[book.workIds[0]],
				[joined.workId],
				[book.workIds[1]],
			])
			expect(series.volumes.map((v) => v.readingOrder)).toEqual([1, 2, 3])
			expect(series.totals).toMatchObject({ volumes: 3, works: 3, chapters: 3 })
			expect(
				series.volumes[0].works[0].chapters[0].participatesInAdaptation,
			).toBe(false)
			expect(
				series.volumes[1].works[0].chapters[0].participatesInAdaptation,
			).toBe(true)
			await expect(
				resumed.call('import.file', {
					sourcePath: c,
					title: '秋',
					folder: root,
					encoding: 'utf-8',
					join: { projectDir, seriesId: target.seriesId },
					readingOrder: 8,
				}),
			).rejects.toThrow()
			expect(await resumed.call('crew.series', { workId })).toEqual(series)
		} finally {
			await resumed.host.shutdown()
		}
	}))
it('C03 / C04 / B03 领域改名校验修订并广播，跨作角色按实际登场的 ID 去重，不按姓名或继承计数', () =>
	hostTest(async ({ root, call, create, events }) => {
		const { projectDir, workId } = await create()
		const target = await call('import.target', { projectDir })
		const joined = await call('import.file', {
			sourcePath: join(root, '庭院.txt'),
			encoding: 'utf-8',
			title: '下卷',
			folder: root,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		})
		if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
		const initial = await call('crew.series', { workId })
		const revision = initial.volumes[0].works[0].outlineRevision
		events.length = 0
		const renamed = await call('work.rename', {
			workId,
			title: '上卷',
			expectedOutlineRevision: revision,
		})
		expect(renamed).toEqual({
			workId,
			title: '上卷',
			outlineRevision: revision + 1,
		})
		expect(events.map((e) => e.type)).toEqual(
			expect.arrayContaining(['crew.boardChanged', 'library.changed']),
		)
		await expect(
			call('work.rename', {
				workId,
				title: '过期',
				expectedOutlineRevision: revision,
			}),
		).rejects.toThrow()
		expect(
			(await call('library.list', {})).works.find((w) => w.workId === workId)
				?.title,
		).toBe('上卷')
		using project = await DomainProject.open(projectDir)
		for (const id of ['alice', 'eve'])
			await project.write(projectFiles.character({ level: 'series' }, id), {
				formatVersion,
				entries: [{ id, name: '灯', status: 'confirmed', aliases: [] }],
			})
		for (const volume of initial.volumes) {
			const w = volume.works[0]
			const ref = {
				workId: w.workId,
				volumeId: volume.volumeId,
				chapterId: w.chapters[0].chapterId,
			}
			const file = projectFiles.chapter(ref)
			await project.write(file, {
				...(await project.read(file)),
				sceneIds: ['00000001'],
			})
			await project.writeFile(
				projectFiles.scene(ref, '00000001'),
				'scene 夜\nsource p0001-p0001\n\nalice: 灯下。 #0001\nalice: 雨停。 #0002',
			)
		}
		const final = await call('crew.series', { workId })
		expect(final.title).toBe(initial.title)
		expect(final.volumes[0].title).toBe(initial.volumes[0].title)
		expect(final.volumes[0].works[0].title).toBe('上卷')
		expect(final.characters).toEqual([
			{
				characterId: 'alice',
				name: '灯',
				workIds: [workId, joined.workId],
				workCount: 2,
			},
		])
		expect(final.totals.characters).toBe(1)
	}))
it('S11 导入后真实 Creator 注册表启动目录门禁，离线录制再严格回放', () =>
	hostTest(async ({ root, create }) => {
		const { workId, projectDir } = await create('庭院')
		{
			using seed = await DomainProject.open(projectDir)
			await readyOutline(seed, workId)
		}
		for (const mode of ['record', 'strict'] as const) {
			const replayDir = join(root, mode, 'project')
			await cp(projectDir, replayDir, { recursive: true })
			using project = await DomainProject.open(replayDir)
			const h = crewHarness(root, mode, new Map([[workId, project]]))
			try {
				await h.call('crew.start', { workId })
				await h.idle()
				expect((await h.item(workId)).decisionRef.decisionKind).toBe('outline')
				expect(h.requests).toHaveLength(1)
			} finally {
				await h.shutdown()
			}
		}
	}))

it('reopens the same completed import after reconnect; another same-name import gets a numbered folder', () =>
	hostTest(async ({ root, call, host }) => {
		const sourcePath = join(root, 'recover-source.txt')
		await writeFile(sourcePath, body)
		const payload = {
			sourcePath,
			folder: root,
			title: '重连导入',
			seriesId: 'f5601bbd-d2df-491a-a909-a5506e93860c',
			encoding: 'utf-8' as const,
		}
		const first = await call('import.file', payload)
		expect(first.status).toBe('ready')
		if (first.status !== 'ready')
			throw new Error('fixture import did not complete')
		await rm(sourcePath)
		await host.shutdown()
		const reopened = setup(root)
		try {
			expect(await reopened.call('import.file', payload)).toMatchObject({
				status: 'ready',
				workIds: first.workIds,
				projectDir: first.projectDir,
			})
			await writeFile(sourcePath, body)
			expect(
				await reopened.call('import.file', {
					...payload,
					seriesId: '6d53ae10-bbfa-429a-9fbd-17f17fd5561d',
				}),
			).toMatchObject({
				status: 'ready',
				projectDir: `${first.projectDir} (2)`,
			})
			expect(
				(await reopened.call('library.list', {})).works.map(
					(work) => work.workId,
				),
			).toEqual(expect.arrayContaining(first.workIds))
		} finally {
			await reopened.host.shutdown()
		}
	}))

it('returns the same joined volume if an acknowledged join reply is requested again', () =>
	hostTest(async ({ root, call, create }) => {
		const book = await create()
		const sourcePath = join(root, 'join-again.txt')
		await writeFile(sourcePath, body)
		const target = await call('import.target', { projectDir: book.projectDir })
		const payload = {
			sourcePath,
			folder: root,
			title: '秋夜',
			seriesId: '7c4e0545-2819-4195-b311-d660ce14980d',
			encoding: 'utf-8' as const,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		}
		const first = await call('import.file', payload)
		expect(first.status).toBe('joined')
		expect(await call('import.file', payload)).toEqual(first)
		expect((await call('library.list', {})).works).toHaveLength(2)
	}))
it('续作带上前一卷的人物、译名和正在用的立绘，之后两边各改各的；已有设定时不再带', () =>
	hostTest(async ({ root, call, create }) => {
		const { projectDir, workId } = await create()
		const target = await call('import.target', { projectDir })
		const joined = await call('import.file', {
			sourcePath: join(root, '庭院.txt'),
			encoding: 'utf-8',
			title: '下卷',
			folder: root,
			join: { projectDir: target.projectDir, seriesId: target.seriesId },
		})
		if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
		using project = await DomainProject.open(projectDir)
		const refOf = (id: string) => ({
			workId: id,
			volumeId: project.store.getWork(id)?.volumeId ?? '',
		})
		const first = refOf(workId)
		const next = refOf(joined.workId)
		const alice = projectFiles.character({ level: 'work', ...first }, 'alice')
		await project.write(alice, {
			formatVersion,
			entries: [
				{
					id: 'alice',
					name: '灯',
					status: 'confirmed',
					aliases: [],
					major: true,
					firstSeenChapter: 'ch0001',
					costumes: [
						{ id: 'coat', description: '灰外套', fromChapter: 'ch0001' },
					],
				},
			],
		})
		await project.write(projectFiles.digest(first.volumeId), {
			formatVersion,
			volumeId: first.volumeId,
			summary: '灯找到了钥匙。',
		})
		await replaceAssetWithLocalUpload(project, {
			...first,
			assetId: 'alice/coat/neutral',
			kind: 'character',
			imageData: await picture('#598db7'),
			targetRevision: 0,
			metadata: { characterId: 'alice', outfitId: 'coat' },
		})

		expect(await carryEarlierVolumes(project, next)).toBe(true)
		const { character } = await resolveInheritedBible(project, {
			level: 'work',
			...next,
		})
		expect(character).toMatchObject([{ id: 'alice', name: '灯' }])
		// 前一卷的章节号在这里没有意义，留着会让她永远「还没登场」。
		expect(JSON.stringify(character)).not.toContain('ch0001')
		expect(await earlierDigests(project, next)).toContain('灯找到了钥匙')
		const portrait = project.store.getAsset(next.workId, 'alice/coat/neutral')
		expect(portrait).toMatchObject({ status: 'drawn' })
		// 带来的造型已经定过：首章造型不重审，造型编号改了也不重画。
		const settled = { outfits: [], missing: [] }
		expect(initialOutfits(project, next.workId)).toEqual(settled)
		await project.write(
			projectFiles.character({ level: 'work', ...next }, 'alice'),
			{
				formatVersion,
				entries: [
					{
						...character[0],
						costumes: [{ id: 'grey_coat', description: '灰外套' }],
					},
				],
			},
		)
		expect(initialOutfits(project, next.workId)).toEqual(settled)
		const own = portrait?.currentContent?.path ?? ''
		expect(own).toContain(next.workId)
		await project.writeFile(own, Buffer.from('重画'))
		expect(
			(
				await project.readFile(
					project.store.getAsset(first.workId, 'alice/coat/neutral')
						?.currentContent?.path ?? '',
				)
			).toString(),
		).not.toBe('重画')
		expect(await carryEarlierVolumes(project, next)).toBe(false)
	}))
