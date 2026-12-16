import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
	createCreatorRuntime,
	createCrewAppRuntime,
} from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
	SourceCitation,
} from '../../../packages/creator/src/contract'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { remap } from '../../../packages/creator/src/domain/source'
import {
	createRegistry,
	type Registry,
} from '../../../packages/creator/src/registry'
import { createReplayFetch } from '../../../packages/creator/src/replay'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'

let root: string
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'nl-k3-'))
})
afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})
const signal = new AbortController().signal
function call<K extends Command>(
	registry: Registry,
	name: K,
	input: CommandInput<K>,
) {
	return registry.run(name, input, signal) as Promise<CommandOutput<K>>
}
function start(mode: string) {
	return createCreatorRuntime({
		dataDir: join(root, mode, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
}
async function illustrated() {
	const zip = new ZipWriter(new Uint8ArrayWriter())
	const image = await sharp({
		create: { width: 24, height: 32, channels: 3, background: '#145693' },
	})
		.png()
		.toBuffer()
	const files = {
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.png" media-type="image/png"/><item id="b" href="b.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>',
		'body.xhtml':
			'<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="a.png"/><h1>第一章 门</h1><p>她推开门。</p><p>微风吹过庭院。</p><img src="b.png"/><p>那边一片寂静。</p><h1>第二章 路</h1><p>河上的桥。</p><p>她推开门。</p></body></html>',
		'a.png': image,
		'b.png': image,
	}
	for (const [path, content] of Object.entries(files))
		await zip.add(
			path,
			typeof content === 'string'
				? new TextReader(content)
				: new Uint8ArrayReader(content),
		)
	const path = join(root, '庭院.epub')
	await writeFile(path, await zip.close())
	return path
}

function crew(mode: 'record' | 'strict', projectDir: string, workId: string) {
	let done = Promise.withResolvers<void>()
	let replayed = 0
	const responses: Response[] = []
	const events: EventEnvelope['event'][] = []
	const app = createCrewAppRuntime({
		cacheDir: join(root, mode, 'cache'),
		resolveProjectDir: async () => projectDir,
		publishEvent: ({ event }) => events.push(event),
		resolveModel: async () => ({
			model: {
				id: 'source',
				name: 'source',
				api: 'openai-completions',
				provider: 'custom',
				baseUrl: 'https://offline.invalid/v1',
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				reasoning: false,
				contextWindow: 128000,
				maxTokens: 4096,
			},
			apiKey: 'offline-fixture',
		}),
		fetch: createReplayFetch({
			mode,
			directory: join(root, 'cassette'),
			normalizeIds: true,
			rebindIds: true,
			fetch: async () => {
				if (mode === 'strict') throw new Error('严格回放不应访问网络')
				const response = responses.shift()
				if (!response) throw new Error('未预期的模型请求')
				return response
			},
			onReplay: async () => {
				replayed++
			},
		}),
		onActiveChange: (_id, active) => {
			if (!active) done.resolve()
		},
	})
	const registry = createRegistry()
	app.register(registry)
	async function turn(text: string, name: string, args: unknown) {
		const review =
			name === 'review_submit' || name === 'review_return_to_writer'
		const {
			session: { sessionId },
		} = await call(registry, 'session.open', {
			workId,
			role: review ? 'reviewer' : 'archivist',
			anchorKind: review ? 'chapter' : 'import',
			anchorId: review
				? 'ch0001'
				: (await call(registry, 'bibleAssets.sourcePage', { workId, limit: 1 }))
						.items[0].anchor.importId,
		})
		const address = { workId, sessionId }
		const from = events.length
		if (review) await call(registry, 'session.subscribe', address)
		done = Promise.withResolvers<void>()
		if (mode === 'record')
			responses.push(kernelSse(name, args), textSse('已处理。'))
		const sent = await call(registry, 'session.send', { ...address, text })
		expect(sent.mode).toBe('started')
		await done.promise
		const { entries } = await call(registry, 'session.get', {
			workId,
			sessionId,
		})
		expect(entries.at(-1)?.text, JSON.stringify(entries.slice(-3))).toBe(
			'已处理。',
		)
		if (review) {
			const latest = entries.findLast(
				(entry) => entry.seq > sent.entry.seq && entry.card?.kind === 'review',
			)
			expect(latest?.card).toBeDefined()
			await expect
				.poll(() =>
					events
						.slice(from)
						.flatMap((event) =>
							event.type === 'session.delta' &&
							event.payload.sessionId === sessionId
								? (event.payload.cards ?? []).filter(
										(card) =>
											card.kind === 'review' && card.status !== 'running',
									)
								: [],
						),
				)
				.toEqual([latest?.card])
			await call(registry, 'session.unsubscribe', address)
			const reopened = await call(registry, 'session.get', address)
			expect(
				reopened.entries.find((entry) => entry.entryId === latest?.entryId),
			).toEqual(latest)
		}
		return entries
	}
	return {
		async sendCitation(input: CommandInput<'session.send'>) {
			done = Promise.withResolvers<void>()
			if (mode === 'record') responses.push(textSse('已记录选区。'))
			const result = await call(registry, 'session.send', input)
			expect(result.mode).toBe('started')
			await done.promise
			if (mode === 'strict') expect(replayed).toBe(1)
			else expect(responses).toHaveLength(0)
			return result
		},
		turn,
		app,
		registry,
		check: (count = 12) => {
			if (mode === 'strict') expect(replayed).toBe(count)
			else expect(responses).toHaveLength(0)
		},
	}
}

it('C16 / S14：跨章原段边界和四类出处经真实资料员拆章、调序、合章后仍指回选区及原位插图', async () => {
	const sourcePath = await illustrated()
	for (const mode of ['record', 'strict'] as const) {
		const host = start(mode)
		try {
			const result = await call(host.registry, 'import.file', {
				sourcePath,
				folder: join(root, mode),
				title: '庭院',
			})
			if (result.status !== 'ready') throw new Error(JSON.stringify(result))
			const { workId, projectDir } = result
			const { turn, app, registry, check } = crew(mode, projectDir, workId)
			const project = await DomainProject.open(projectDir)
			try {
				const page = await call(registry, 'bibleAssets.sourcePage', { workId })
				expect(page.items.map((x) => x.text)).toEqual([
					'第一章 门',
					'她推开门。',
					'微风吹过庭院。',
					'那边一片寂静。',
					'第二章 路',
					'河上的桥。',
					'她推开门。',
				])
				const [heading, first, chosen, third, secondHeading, fourth, last] =
					page.items
				expect(heading.images).toMatchObject([{ position: 'before', order: 0 }])
				expect(chosen.images).toMatchObject([{ position: 'after', order: 1 }])
				expect(last.anchor).not.toEqual(first.anchor)
				const from = {
					chapterId: chosen.chapterId,
					paragraphId: chosen.paragraphId,
					offset: 2,
				}
				const to = {
					chapterId: fourth.chapterId,
					paragraphId: fourth.paragraphId,
					offset: 3,
				}
				const selection = await call(registry, 'source.captureCitation', {
					workId,
					from,
					to,
				})
				expect(selection).toEqual({
					anchors: [
						chosen.anchor,
						third.anchor,
						secondHeading.anchor,
						fourth.anchor,
					],
					startOffset: 2,
					endOffset: 3,
				})
				await expect(
					call(registry, 'source.captureCitation', {
						workId,
						from: to,
						to: from,
					}),
				).rejects.toMatchObject({ code: 'validation' })
				const missing = { ...chosen.anchor, importId: 'absent' }
				await expect(
					call(registry, 'source.resolveCitation', {
						workId,
						citation: { ...selection, anchors: [missing] },
					}),
				).rejects.toMatchObject({ code: 'not_found' })
				await expect(
					call(registry, 'bibleAssets.sourcePage', { workId, anchor: missing }),
				).rejects.toMatchObject({ code: 'not_found' })
				const chapter = {
					workId,
					volumeId: chosen.volumeId,
					chapterId: chosen.chapterId,
				}
				const doc = await project.read(projectFiles.chapter(chapter))
				const sceneId = '12345678'
				await project.write(projectFiles.chapter(chapter), {
					...doc,
					sceneIds: ['12345677', sceneId, '12345679'],
				})
				await project.writeFile(
					projectFiles.scene(chapter, '12345677'),
					'scene 开门\nsource p0001-p0002\n\n: 她推开门。 #ab12\n',
				)
				await project.writeFile(
					projectFiles.scene(chapter, '12345679'),
					'scene 寂静\nsource p0004-p0004\n\n: 那边一片寂静。 #ab13\n',
				)
				await project.writeFile(
					projectFiles.scene(chapter, sceneId),
					'scene 庭院\nsource p0003-p0003\n\n: 微风吹过庭院。 #cafe\n',
				)
				const editor = await call(host.registry, 'editor.open', {
					workId,
					chapterId: chosen.chapterId,
				})
				const scene = editor.chapter.scenes[1].citation
				expect(scene).toEqual(chosen.citation)
				await call(host.registry, 'editor.close', {
					workId,
					chapterId: chosen.chapterId,
					editorId: editor.editorId,
				})
				await turn('记下人物的证据', 'bible_write', {
					collection: 'character',
					entry: {
						id: 'yao',
						name: '遥',
						aliases: [],
						status: 'confirmed',
						evidence: [
							{ chapterId: chosen.chapterId, paragraphId: chosen.paragraphId },
						],
					},
				})
				await turn('写入术语和译名', 'bible_write', {
					collection: 'glossary',
					entry: {
						id: 'garden',
						original: '庭院',
						written: 'Garden',
						category: '地点',
						status: 'confirmed',
					},
				})
				const entries = await turn('核对第三段', 'review_submit', {
					chapterId: chosen.chapterId,
					verdict: 'revise',
					summary: '原文有风。守卫挥手放行，是后续情节的伏笔。',
					issues: [
						{
							category: 'fidelity',
							severity: 'major',
							sourceParagraphId: chosen.paragraphId,
							description: '原文提到了风',
							suggestion: '保留吹风的描写',
						},
					],
				})
				const cards = entries.filter((entry) => entry.card?.kind === 'review')
				expect(cards).toHaveLength(1)
				expect(cards[0]).toMatchObject({
					actor: 'reviewer',
					focus: { kind: 'chapter', id: chosen.chapterId },
					card: {
						status: 'warning',
						title: expect.stringContaining('审校需修改'),
						summary:
							'共 1 项（严重 0 / 主要 1 / 轻微 0）。审稿评语：原文有风。守卫挥手放行，是后续情节的伏笔。',
						fields: expect.arrayContaining([
							expect.objectContaining({
								citation: chosen.citation,
								value: expect.stringContaining(
									'原文提到了风；建议：保留吹风的描写',
								),
							}),
						]),
					},
				})
				const review = cards[0].card?.fields?.find(
					(field) => field.citation,
				)?.citation
				expect(review).toEqual(chosen.citation)
				await call(registry, 'session.open', {
					workId,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: chosen.chapterId,
				})
				const returned = await turn('退回修正', 'review_return_to_writer', {
					chapterId: chosen.chapterId,
					summary: '给开场保留一点风声。',
					requiredFixes: [
						{
							sourceParagraphId: chosen.paragraphId,
							issue: '少了风声',
							guidance: '保留吹风的描写',
						},
					],
				})
				expect(
					returned.filter((entry) => entry.card?.kind === 'review'),
				).toHaveLength(2)
				const sync = project.store
					.listSessions(workId)
					.filter(
						(session) =>
							session.role === 'writer' || session.role === 'producer',
					)
					.flatMap((session) =>
						project.store
							.listSessionEntries(session.sessionId)
							.filter(
								(entry) => entry.content.kind === 'review_return_to_writer',
							)
							.map((entry) => [session.role, entry.content.requiredFixes]),
					)
				expect(sync).toEqual(
					expect.arrayContaining([
						[
							'writer',
							[
								expect.objectContaining({
									issue: '少了风声',
									guidance: '保留吹风的描写',
								}),
							],
						],
						[
							'producer',
							[
								expect.objectContaining({
									issue: '少了风声',
									guidance: '保留吹风的描写',
								}),
							],
						],
					]),
				)
				const failed = await turn('提交不存在章节', 'review_submit', {
					chapterId: 'ch9999',
					verdict: 'pass',
					summary: '不应覆盖已有结论。',
					issues: [],
				})
				const afterFailure = failed.filter(
					(entry) => entry.card?.kind === 'review',
				)
				expect(afterFailure).toHaveLength(3)
				expect(afterFailure[0]).toEqual(cards[0])
				expect(afterFailure.at(-1)?.card).toMatchObject({
					status: 'error',
					title: '提交审校结论失败',
					summary: '找不到指定章节，无法提交审校结果。',
				})
				const bible = await call(registry, 'bibleAssets.list', { workId })
				expect(
					bible.citations?.map((ref) => ref.kind),
					JSON.stringify(bible.bible),
				).toEqual(['evidence', 'term', 'translation'])
				const refs = [
					...(bible.citations ?? []).map((x) => x.citation),
					scene,
					review,
				].filter((ref): ref is SourceCitation => ref !== undefined)
				expect(refs).toHaveLength(5)
				const returnRoute = { workId, view: 'bible', itemId: 'garden' }
				async function verify(
					chapterId: string,
					paragraphId: string,
					seq: number,
					title: string,
				) {
					const resolved = await call(registry, 'source.resolveCitation', {
						workId,
						citation: selection,
						returnRoute,
					})
					expect(resolved.route).toMatchObject({
						workId,
						view: 'source',
						chapterId,
						focus: { kind: 'paragraph', id: paragraphId },
					})
					expect(resolved.label).toContain(title)
					expect(resolved.returnRoute).toEqual(returnRoute)
					expect(resolved.highlights.map((hit) => hit.excerpt)).toEqual([
						'吹过庭院。',
						'那边一片寂静。',
						'第二章 路',
						'河上的',
					])
					expect(resolved.highlights[0]).toMatchObject({
						chapterSeq: seq,
						chapterId,
						paragraphId,
						startOffset: 2,
						anchor: chosen.anchor,
					})
					expect(resolved.highlights[3]).toMatchObject({
						endOffset: 3,
						anchor: fourth.anchor,
					})
					for (const [i, citation] of refs.entries()) {
						const target = await call(registry, 'source.resolveCitation', {
							workId,
							citation,
							returnRoute,
						})
						expect(target.returnRoute).toEqual(returnRoute)
						expect(target.highlights).toMatchObject([
							{
								chapterId,
								paragraphId,
								anchor: chosen.anchor,
								excerpt: i === 1 || i === 2 ? '庭院' : chosen.text,
							},
						])
					}
					const listing = await call(registry, 'bibleAssets.list', { workId })
					expect(listing.citations).toEqual(
						bible.citations?.map((ref) => ({
							...ref,
							target: { ...ref.target, revision: expect.any(Number) },
						})),
					)
					const hits = await call(registry, 'bibleAssets.sourcePage', {
						workId,
						query: '微风吹过',
					})
					expect(hits.items).toMatchObject([
						{ chapterId, paragraphId, anchor: chosen.anchor },
					])
					const context = await call(registry, 'bibleAssets.sourcePage', {
						workId,
						cursor: resolved.cursor,
						before: 1,
						after: 1,
					})
					const target = context.items[context.anchorIndex ?? -1]
					expect(target.anchor).toEqual(chosen.anchor)
					expect(target.images).toEqual(chosen.images)
					expect(context.items.at(-1)?.text).toBe(third.text)
					expect(target.images[0].cachePath).toBeTruthy()
					expect(
						(
							await readFile(
								join(root, mode, 'cache', target.images[0].cachePath ?? ''),
							)
						)
							.subarray(1, 4)
							.toString(),
					).toBe('PNG')
				}
				const split = 'split'
				await turn('从第三段开新章', 'source_edit_volumes', {
					action: 'split_chapter',
					chapterId: chosen.chapterId,
					newChapterId: split,
					newChapterTitle: '庭院',
					splitBeforeParagraphId: chosen.paragraphId,
				})
				await verify(split, 'p0001', 2, '庭院')
				await turn('把新章放在最后', 'source_edit_volumes', {
					action: 'reorder_chapters',
					chapterOrder: [chosen.chapterId, fourth.chapterId, split],
				})
				await verify(split, 'p0001', 3, '庭院')
				await turn('合并最后两章', 'source_edit_volumes', {
					action: 'merge_chapters',
					primaryChapterId: fourth.chapterId,
					secondaryChapterId: split,
					mergedTitle: '河畔',
				})
				await verify(fourth.chapterId, 'p0004', 2, '河畔')
				check(16)
				expect(() => remap(project.database, [workId], [])).toThrow(/事务/)
				expect(() =>
					project.store.runInTransaction(() => {
						remap(project.database, [workId], [])
						throw new Error('模拟回滚')
					}),
				).toThrow('模拟回滚')
				await verify(fourth.chapterId, 'p0004', 2, '河畔')
			} finally {
				await app.shutdown()
				project.close()
			}
		} finally {
			await host.shutdown()
		}
	}
}, 30000)

it('S15：六卷同文命中各自的作品与卷；从第一卷复用末卷出处不会落到同名段', async () => {
	const host = start('series')
	try {
		const sourcePaths = await Promise.all(
			Array.from({ length: 6 }, async (_, i) => {
				const path = join(root, `第${i + 1}卷.md`)
				await writeFile(
					path,
					`# 第${i + 1}卷\n\n相同的庭院里开着花。\n\n第${i + 1}卷的夜。\n`,
				)
				return path
			}),
		)
		const result = await call(host.registry, 'import.file', {
			sourcePath: sourcePaths[0],
			sourcePaths,
			folder: root,
			title: '六卷',
		})
		if (result.status !== 'ready') throw new Error(JSON.stringify(result))
		const { workId, workIds } = result
		expect(new Set(workIds).size).toBe(6)
		const query = '相同的庭院'
		const local = await call(host.registry, 'bibleAssets.sourcePage', {
			workId,
			query,
		})
		expect(local.items).toHaveLength(1)
		const matches = await call(host.registry, 'bibleAssets.sourcePage', {
			workId,
			scope: 'series',
			query,
		})
		expect(matches.items.map((item) => item.workId)).toEqual(workIds)
		expect(matches.items.map((item) => item.volumeId)).toEqual([
			'v0001',
			'v0002',
			'v0003',
			'v0004',
			'v0005',
			'v0006',
		])
		const sixth = matches.items[5]
		expect(sixth.anchor.sourceWorkId).toBe(workIds[5])
		const resolved = await call(host.registry, 'source.resolveCitation', {
			workId,
			citation: sixth.citation,
			returnRoute: { workId, view: 'bible' },
		})
		expect(resolved.route).toMatchObject({
			workId: workIds[5],
			chapterId: sixth.chapterId,
			resultRef: { volumeId: 'v0006' },
		})
		expect(resolved.returnRoute).toEqual({ workId, view: 'bible' })
		const page = await call(host.registry, 'bibleAssets.sourcePage', {
			workId,
			cursor: resolved.cursor,
			before: 0,
			after: 1,
		})
		expect(page.items.map((x) => x.text)).toEqual([
			'相同的庭院里开着花。',
			'第6卷的夜。',
		])
		expect(page.items[0].anchor).toEqual(sixth.anchor)
		const revised = await call(host.registry, 'import.revise', {
			projectDir: result.projectDir,
			layout: { ...result.layout, volumes: [result.layout.volumes[0]] },
		})
		if (revised.status !== 'ready') throw new Error(JSON.stringify(revised))
		expect(revised.workIds).toEqual([workId])
		const moved = await call(host.registry, 'source.resolveCitation', {
			workId,
			citation: sixth.citation,
		})
		expect(moved.route).toMatchObject({
			workId,
			resultRef: { volumeId: 'v0001' },
		})
		expect(moved.highlights).toMatchObject([
			{ anchor: sixth.anchor, chapterSeq: 6, excerpt: sixth.text },
		])
		const after = await call(host.registry, 'bibleAssets.sourcePage', {
			workId,
			query,
		})
		expect(after.items.map((row) => row.anchor)).toEqual(
			matches.items.map((row) => row.anchor),
		)
	} finally {
		await host.shutdown()
	}
})

it('加入已有系列时，原图保存在独立卷目录并能按原段读取', async () => {
	const host = start('join')
	try {
		const path = join(root, '序章.md')
		await writeFile(path, '# 序章\n\n她推开门。\n')
		const initial = await call(host.registry, 'import.file', {
			sourcePath: path,
			folder: root,
			title: '已有系列',
		})
		if (initial.status !== 'ready') throw new Error(JSON.stringify(initial))
		const joined = await call(host.registry, 'import.file', {
			sourcePath: await illustrated(),
			folder: root,
			title: '庭院',
			join: { projectDir: initial.projectDir, seriesId: 'series' },
		})
		if (joined.status !== 'joined') throw new Error(JSON.stringify(joined))
		const page = await call(host.registry, 'bibleAssets.sourcePage', {
			workId: joined.workId,
			query: '微风吹过',
		})
		expect(page.items).toHaveLength(1)
		const [item] = page.items
		expect(item.anchor.sourceWorkId).toEqual(joined.workId)
		expect(item.images).toMatchObject([
			{ position: 'after', cachePath: expect.stringContaining('crew/') },
		])
		expect(item.images[0].contentRef.path).toContain(joined.volumes[0].volumeId)
		const context = await call(host.registry, 'bibleAssets.sourcePage', {
			workId: initial.workId,
			anchor: item.anchor,
			before: 2,
			after: 0,
		})
		expect(context.workId).toBe(joined.workId)
		expect(context.items[0].images).toMatchObject([{ position: 'before' }])
		expect(context.items[2].images).toEqual(item.images)
	} finally {
		await host.shutdown()
	}
})

it('58：原文引用从草稿发给成员，拆章、合章和移出目录后仍能高亮同一原段', async () => {
	const sourcePath = await illustrated()
	for (const mode of ['record', 'strict'] as const) {
		const host = start(mode)
		try {
			const imported = await call(host.registry, 'import.file', {
				sourcePath,
				folder: join(root, mode),
				title: '庭院',
			})
			if (imported.status !== 'ready') throw new Error(JSON.stringify(imported))
			const { workId, projectDir, layout } = imported
			const { app, registry, sendCitation, turn, check } = crew(
				mode,
				projectDir,
				workId,
			)
			try {
				const { items } = await call(registry, 'bibleAssets.sourcePage', {
					workId,
				})
				const chosen = items[6]
				expect(chosen).toMatchObject({
					chapterId: 'ch0002',
					paragraphId: 'p0003',
					text: '她推开门。',
				})
				expect(items[1].text).toBe(chosen.text)
				expect(items[1].anchor).not.toEqual(chosen.anchor)
				const point = {
					chapterId: chosen.chapterId,
					paragraphId: chosen.paragraphId,
				}
				const citation = await call(registry, 'source.captureCitation', {
					workId,
					from: { ...point, offset: 1 },
					to: { ...point, offset: 4 },
				})
				expect(citation).toEqual({
					anchors: [chosen.anchor],
					startOffset: 1,
					endOffset: 4,
				})
				const citations = [{ label: '门边片段', excerpt: '推开门', citation }]
				const writer = {
					workId,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: chosen.chapterId,
				} as const
				const {
					session: { sessionId },
				} = await call(registry, 'session.open', writer)
				const key = {
					workId,
					kind: 'session',
					ownerId: sessionId,
					baseRevision: 1,
				} as const
				const { draft } = await call(registry, 'crew.draft.put', {
					...key,
					content: { citations },
				})
				expect(
					(await call(registry, 'crew.draft.get', key)).draft?.content
						.citations,
				).toEqual(citations)
				const sent = await sendCitation({
					workId,
					sessionId,
					draft: { draftId: draft.draftId, baseRevision: 1 },
				})
				expect(sent.entry.citations).toEqual(citations)
				expect((await call(registry, 'crew.draft.get', key)).draft).toBeNull()
				async function verify(chapterId: string, paragraphId: string) {
					const { entries } = await call(registry, 'session.get', {
						workId,
						sessionId,
					})
					const messages = entries.filter(
						(entry) =>
							entry.messageRole === 'user' || entry.messageRole === 'assistant',
					)
					expect(messages.map((m) => m.messageRole)).toEqual([
						'user',
						'assistant',
					])
					expect(messages[1].text).toBe('已记录选区。')
					for (const entry of messages) {
						expect(entry.citations).toEqual(citations)
						const ref = entry.citations?.[0]
						if (!ref || !('citation' in ref)) throw new Error('缺少原文引用。')
						const resolved = await call(registry, 'source.resolveCitation', {
							workId,
							citation: ref.citation,
						})
						expect(resolved.route).toMatchObject({
							workId,
							chapterId,
							focus: { id: paragraphId },
						})
						expect(resolved.highlights).toMatchObject([
							{
								anchor: chosen.anchor,
								chapterId,
								paragraphId,
								excerpt: '推开门',
								startOffset: 1,
								endOffset: 4,
							},
						])
					}
				}
				async function revise(chapters: typeof layout.chapters) {
					const result = await call(host.registry, 'import.revise', {
						projectDir,
						layout: { ...layout, chapters },
					})
					if (result.status !== 'ready') throw new Error(JSON.stringify(result))
				}
				await verify('ch0002', 'p0003')
				const read = await turn('只读末段', 'source_read', {
					chapterId: chosen.chapterId,
					fromParagraph: chosen.paragraphId,
					toParagraph: chosen.paragraphId,
				})
				const search = await turn('在第二章检索推开门', 'source_search', {
					query: '推开门',
					chapterIds: [chosen.chapterId],
				})
				for (const entries of [read, search]) {
					expect(entries.at(-1)?.citations).toMatchObject([
						{ excerpt: chosen.text, citation: chosen.citation },
					])
				}
				check(5)
				const first = layout.chapters[0]
				const sections = [
					first,
					{ title: '桥', start: 4, end: 6 },
					{ title: '门', start: 6, end: 7 },
				]
				// 在原段位置与后继均写入后让 SQLite 中止本次实际重排，检查二者一起回滚。
				const project = await DomainProject.open(projectDir)
				try {
					project.database.exec(`CREATE TRIGGER stop_relayout BEFORE DELETE ON chapter
						WHEN EXISTS (SELECT 1 FROM anchor_redirect WHERE old_id='ch0002')
						AND EXISTS (SELECT 1 FROM source_location WHERE chapter_id='ch0003')
						BEGIN SELECT RAISE(ABORT, '中断重排'); END`)
					await expect(revise(sections)).rejects.toThrow('中断重排')
					expect(
						(await call(registry, 'session.open', writer)).session.redirect,
					).toBeUndefined()
					await verify('ch0002', 'p0003')
					project.database.exec('DROP TRIGGER stop_relayout')
				} finally {
					project.close()
				}
				await revise(sections)
				const split = await call(registry, 'session.open', {
					...writer,
					focus: { kind: 'chapter', id: 'ch0003', chapterId: 'ch0003' },
				})
				expect(split).toMatchObject({
					created: false,
					session: {
						sessionId,
						anchorId: 'ch0003',
						redirect: {
							oldLabel: layout.chapters[1].title,
							successorIds: ['ch0002', 'ch0003'],
						},
					},
				})
				expect(
					(await call(registry, 'session.open', writer)).session.anchorId,
				).toBe('ch0002')
				await verify('ch0003', 'p0001')
				const other = { ...writer, anchorId: 'ch0003' }
				const tail = await call(registry, 'session.open', other)
				expect(tail.created).toBe(true)
				await revise([first, { title: '归途', start: 4, end: 7 }])
				for (const [address, id, oldLabel] of [
					[writer, sessionId, layout.chapters[1].title],
					[other, tail.session.sessionId, '门'],
				] as const) {
					expect(await call(registry, 'session.open', address)).toMatchObject({
						created: false,
						session: {
							sessionId: id,
							anchorId: 'ch0002',
							redirect: { oldLabel, successorIds: ['ch0002'] },
						},
					})
					expect(
						(await call(registry, 'session.get', { workId, sessionId: id }))
							.session.anchorId,
					).toBe(address.anchorId)
				}
				await verify('ch0002', 'p0003')
				await revise([first])
				expect(
					(await call(registry, 'session.get', { workId, sessionId })).session
						.redirect,
				).toEqual({ oldLabel: layout.chapters[1].title, successorIds: [] })
				const before = await call(registry, 'session.list', { workId })
				for (const address of [writer, other]) {
					await expect(
						call(registry, 'session.open', address),
					).rejects.toMatchObject({ code: 'not_found' })
				}
				expect(await call(registry, 'session.list', { workId })).toEqual(before)
				await verify('orig0001', 'p0003')
				// 同名新章再占第二个位置，也不能冒用已删除旧章和已合并尾章的会话。
				await revise([
					{ title: '开端', start: 0, end: 2 },
					{ title: layout.chapters[1].title, start: 2, end: 4 },
				])
				const next = await call(registry, 'bibleAssets.sourcePage', {
					workId,
					query: '微风吹过',
				})
				expect(next.items).toMatchObject([
					{ chapterId: 'ch0004', anchor: items[2].anchor },
				])
				expect(
					(
						await call(registry, 'session.open', {
							...writer,
							anchorId: next.items[0].chapterId,
						})
					).created,
				).toBe(true)
				for (const address of [writer, other])
					await expect(
						call(registry, 'session.open', address),
					).rejects.toMatchObject({ code: 'not_found' })
			} finally {
				await app.shutdown()
			}
		} finally {
			await host.shutdown()
		}
	}
}, 30000)
