import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	CommandOutput,
	OutlineSelection,
} from '../../../packages/creator/src/contract'
import { illustrationSources } from '../../../packages/creator/src/domain/illustrations'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	authorChapters,
	bindDecision,
	crewHarness,
	type Harness,
	noChapterModel,
	prepareVisualResult,
	readyOutline,
	replayScenario,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelSseTurn } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import { volume, work, workA, workB } from '../../fixtures/work-packages/series'

type Context = {
	layout: Extract<CommandOutput<'import.file'>, { status: 'ready' }>['layout']
	workId: string
	p: DomainProject
	h: Harness
	host: ReturnType<typeof createCreatorRuntime>
	mode: 'record' | 'strict'
}
async function book(root: string, illustrated: boolean) {
	const labels = ['一', '二', '三', '四', '五', '六']
	const chapters = labels.map((label) => [
		`第${label}章 庭院${label}`,
		`第${label}座石桥。`,
		'她推开木门。',
		'雨停了。',
	])
	const path = join(root, illustrated ? '庭院.epub' : '庭院.txt')
	if (!illustrated) {
		await writeFile(path, chapters.map((c) => c.join('\n\n')).join('\n\n'))
		return path
	}
	const zip = new ZipWriter(new Uint8ArrayWriter())
	await zip.add(
		'META-INF/container.xml',
		new TextReader(
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		),
	)
	await zip.add(
		'book.opf',
		new TextReader(
			'<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.png" media-type="image/png"/><item id="b" href="b.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>',
		),
	)
	const html = chapters
		.map(
			([title, bridge, door, rain], index) =>
				'<h1>' +
				title +
				'</h1><p>' +
				bridge +
				'</p>' +
				(index < 2 ? `<img src="${index ? 'b' : 'a'}.png"/>` : '') +
				'<p>' +
				door +
				'</p><p>' +
				rain +
				'</p>',
		)
		.join('')
	await zip.add(
		'body.xhtml',
		new TextReader(
			'<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
				html +
				'</body></html>',
		),
	)
	for (const [name, color] of [
		['a', '#347799'],
		['b', '#784436'],
	]) {
		const data = await sharp({
			create: { width: 48, height: 32, channels: 3, background: color },
		})
			.png()
			.toBuffer()
		await zip.add(`${name}.png`, new Uint8ArrayReader(data))
	}
	await writeFile(path, await zip.close())
	return path
}

async function imported(
	run: (c: Context) => Promise<void>,
	illustrated = false,
	screen = false,
) {
	const root = await mkdtemp(join(tmpdir(), 'nl-13-book-'))
	try {
		const sourcePath = await book(root, illustrated)
		for (const mode of ['record', 'strict'] as const) {
			const host = createCreatorRuntime({
				dataDir: join(root, mode, 'data'),
				generation: 1,
				cipher: createTestCipher(),
				keychainAvailable: true,
			})
			try {
				const result = (await host.registry.run(
					'import.file',
					{ sourcePath, title: '庭院', folder: join(root, mode) },
					new AbortController().signal,
				)) as CommandOutput<'import.file'>
				if (result.status !== 'ready') throw new Error(JSON.stringify(result))
				const { projectDir, workId } = result
				const p = await DomainProject.open(projectDir)
				const h = crewHarness(root, mode, new Map([[workId, p]]), {
					imageEngine: screen
						? {
								async renderImage() {
									throw new Error('本路径不应生成图片')
								},
							}
						: undefined,
					offlineTurn: (n) => {
						if (!screen) return
						if (n === 1)
							return kernelSseTurn('先看两张原图。', [
								{
									name: 'source_screen_illustrations',
									args: { action: 'list' },
								},
							])
						if (n !== 2) return
						const [first, second] = illustrationSources(p, workId)
						return kernelSseTurn('已核对两张原书插图。', [
							{
								name: 'source_screen_illustrations',
								args: {
									action: 'assign',
									illustrationId: first.illustrationId,
									category: 'location',
									note: '庭院石桥',
								},
							},
							{
								name: 'source_screen_illustrations',
								args: {
									action: 'reject',
									illustrationId: second.illustrationId,
									category: 'other',
									note: '非正文装饰',
								},
							},
						])
					},
				})
				try {
					await readyOutline(p, workId)
					await run({ workId, p, h, host, mode, layout: result.layout })
					expect(h.requests).toHaveLength(screen ? 3 : 1)
					if (screen) {
						const { messages } = JSON.parse(h.requests[1]) as {
							messages: {
								role: string
								content:
									| string
									| { type: string; image_url?: { url: string } }[]
							}[]
						}
						const urls = messages.flatMap((m) =>
							Array.isArray(m.content)
								? m.content.flatMap((b) =>
										b.image_url ? [b.image_url.url] : [],
									)
								: [],
						)
						expect(urls).toHaveLength(2)
						const rgb = await Promise.all(
							urls.map(async (url) => {
								const bytes = Buffer.from(url.split(',')[1], 'base64')
								return [
									...(
										await sharp(bytes).removeAlpha().raw().toBuffer()
									).subarray(0, 3),
								]
							}),
						)
						expect(rgb).toEqual([
							[0x34, 0x77, 0x99],
							[0x78, 0x44, 0x36],
						])
					}
				} finally {
					await h.shutdown()
					p.close()
				}
			} finally {
				await host.shutdown()
			}
		}
	} finally {
		await rm(root, { force: true, recursive: true })
	}
}
async function prepare(c: Context) {
	const { workId, h } = c
	await h.call('crew.start', { workId })
	await h.idle()
	const review = await h.item(workId)
	expect(review.decisionRef.decisionKind).toBe('outline')
	await h.call('crew.stop', { workId })
	return review
}
async function revise(h: Harness, workId: string, selection: OutlineSelection) {
	const { itemId } = await h.call('workflow.outline.propose', { workId })
	const { decisionRef } = await h.call('crew.item', { workId, itemId })
	if (!decisionRef) throw new Error('回看未生成目录提案。')
	return h.call(
		'session.proposal.resolve',
		bindDecision(decisionRef, selection),
	)
}
async function player(c: Context) {
	const res = (await c.host.registry.run(
		'production.playerStatus',
		{ workId: c.workId, directory: c.p.root },
		new AbortController().signal,
	)) as CommandOutput<'production.playerStatus'>
	return res.chapters.map((ch) => ch.chapterId)
}
it('G2 B8：连续两次导入合章，原会话与第三章第二段引用一起追到第一章', async () => {
	await imported(async ({ host, h, p, workId, layout }) => {
		const [first, second, third, ...rest] = layout.chapters
		expect(layout.chapters).toHaveLength(6)
		const writer = {
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: 'ch0003',
		} as const
		const { session } = await h.call('session.open', writer)
		// 末章本身不参与合并，但两次向前移位，中间章号上没有自己的会话。
		const tail = { ...writer, anchorId: 'ch0006' }
		const oldTail = await h.call('session.open', tail)
		const { items } = await h.call('bibleAssets.sourcePage', {
			workId,
			chapterId: writer.anchorId,
		})
		const paragraph = items[1]
		expect(paragraph).toMatchObject({
			text: '她推开木门。',
			paragraphId: 'p0002',
		})
		const sent = await h.call('session.send', {
			workId,
			sessionId: session.sessionId,
			citations: [
				{
					label: third.title,
					excerpt: paragraph.text,
					citation: paragraph.citation,
				},
			],
		})
		await h.settled()
		expect(sent.entry.citations?.[0]).toMatchObject({
			citation: paragraph.citation,
		})
		async function merge(chapters: typeof layout.chapters) {
			const result = await host.registry.run(
				'import.revise',
				{ projectDir: p.root, layout: { ...layout, chapters } },
				new AbortController().signal,
			)
			expect(result).toMatchObject({ status: 'ready', workId })
		}
		async function verify(chapterId: string) {
			const resolved = await h.call('source.resolveCitation', {
				workId,
				citation: paragraph.citation,
			})
			expect(resolved.route.chapterId).toBe(chapterId)
			expect(resolved.highlights).toMatchObject([
				{ chapterId, anchor: paragraph.anchor, excerpt: paragraph.text },
			])
			expect(await h.call('session.open', writer)).toMatchObject({
				created: false,
				session: {
					sessionId: session.sessionId,
					title: session.title,
					anchorId: chapterId,
					redirect: { oldLabel: third.title, successorIds: [chapterId] },
				},
			})
		}
		await merge([first, { ...second, end: third.end }, ...rest])
		await verify('ch0002')
		const final = [{ ...first, end: third.end }, ...rest]
		p.database.exec(`CREATE TRIGGER stop_history BEFORE DELETE ON chapter
			WHEN EXISTS (SELECT 1 FROM source_location l JOIN source_anchor a USING(anchor_id)
				WHERE l.chapter_id='ch0001' AND a.original_chapter_id='ch0003')
			BEGIN SELECT RAISE(ABORT,'中断历史归并'); END`)
		await expect(merge(final)).rejects.toThrow('中断历史归并')
		p.database.exec('DROP TRIGGER stop_history')
		await verify('ch0002')
		await merge(final)
		expect(p.store.getChapter(workId, 'ch0002')?.title).toBe(rest[0].title)
		await verify('ch0001')
		const last = p.store.listChapters(workId).at(-1)
		expect(last?.title).toBe(rest[2].title)
		expect((await h.call('session.open', tail)).session).toMatchObject({
			sessionId: oldTail.session.sessionId,
			anchorId: last?.chapterId,
			redirect: { oldLabel: rest[2].title, successorIds: [last?.chapterId] },
		})
	})
})

it('G2 M2：建档、手动打开和资料整理共用原段表的同一条导入会话', async () => {
	await imported(async (c) => {
		const { h, workId } = c
		const { items } = await h.call('bibleAssets.sourcePage', { workId })
		const anchorId = items[0].anchor.importId
		expect(anchorId).not.toBe(workId)
		const scope = { workId, role: 'archivist', anchorKind: 'import' } as const
		const list = async () => (await h.call('session.list', scope)).sessions
		const seeded = await list()
		expect(seeded).toHaveLength(1)
		const { sessionId } = seeded[0]
		const opened = await h.call('session.open', { ...scope, anchorId })
		expect(opened).toMatchObject({
			created: false,
			session: { sessionId, anchorId },
		})
		expect(seeded[0].anchorId).toBe(anchorId)
		await prepare(c)
		expect(await list()).toMatchObject([{ sessionId, anchorId }])
		const { entries } = await h.call('session.get', { workId, sessionId })
		expect(entries.some((e) => e.messageRole === 'assistant')).toBe(true)
		await expect(
			h.call('session.open', { ...scope, anchorId: 'unknown-import' }),
		).rejects.toMatchObject({ code: 'not_found' })
		expect(await list()).toMatchObject([{ sessionId, anchorId }])
	})
})

it('G2 M3：目录草稿清空后重复口头批准，回显原决定与原消息，不重写目录', async () => {
	await replayScenario(async (h, p) => {
		const workId = workA
		await h.call('crew.start', { workId })
		await h.idle()
		const { itemId, decisionRef, sessionId } = await h.item()
		await h.call('crew.stop', { workId })
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		const selection: OutlineSelection = {
			baseRevisions,
			renames: [{ workId, kind: 'chapter', id: 'ch-1', title: '雾中庭院' }],
		}
		await h.call('workflow.outline.draft', { workId, itemId, selection })
		const input = { workId, sessionId, decisionRef, text: '确认' }
		const first = await h.call('session.send', input)
		expect(p.store.getChapter(workId, 'ch-1')?.title).toBe('雾中庭院')
		const outline = await h.call('workflow.outline.get', { workId })
		expect(outline.draft).toBeNull()
		const decision = p.database
			.prepare('SELECT decision_id FROM decision WHERE proposal_id=?')
			.get(decisionRef.proposalId)
		const key = { workId, decisionId: String(decision?.decision_id) }
		const receipt = await h.call('crew.decision', key)
		expect(receipt.acceptedSelection).toEqual(selection)
		expect(await h.call('session.send', input)).toEqual(first)
		expect(await h.call('crew.decision', key)).toEqual(receipt)
		await expect(
			h.call('session.send', { ...input, text: '拒绝' }),
		).rejects.toMatchObject({ code: 'proposal_conflict' })
		expect(await h.call('workflow.outline.get', { workId })).toEqual(outline)
		expect(
			p.database.prepare('SELECT count(*) AS n FROM decision').get()?.n,
		).toBe(1)
		expect(h.requests).toHaveLength(1)
	})
})

it('S13 / C08 / R:601：稀疏目录保留冲突草稿；整卷覆盖未加载章，原书和玩家范围分开，重新纳入不丢段、不重开门禁', async () => {
	await imported(async (c) => {
		const { p, h, workId } = c
		const review = await prepare(c)
		const page = await h.call('canvas.get', {
			workId,
			itemId: review.itemId,
			limit: 1,
		})
		expect(page.total).toBe(6)
		expect(page.items).toHaveLength(1)
		expect(page.nextCursor).toBe('1')
		const before = await h.call('workflow.outline.get', { workId })
		const ids = before.chapters.map((ch) => ch.chapterId)
		const base = before.baseRevisions
		const home = before.volumes[0].volumeId
		const rename = {
			workId,
			kind: 'chapter' as const,
			id: ids[5],
			title: '庭院终章',
		}
		const proposal = bindDecision(review.decisionRef)
		const stale = {
			baseRevisions: [{ workId, outlineRevision: base[0].outlineRevision + 1 }],
			renames: [rename],
			moves: [{ workId, kind: 'chapter' as const, id: ids[4], afterId: null }],
			participation: [
				{ workId, chapterId: ids[0], participatesInAdaptation: false },
			],
		}
		await expect(
			h.call('session.proposal.resolve', { ...proposal, selection: stale }),
		).rejects.toThrow()
		await h.restart()
		expect((await h.item(workId)).itemId).toBe(review.itemId)
		expect(await h.call('workflow.outline.get', { workId })).toEqual({
			...before,
			draft: stale,
		})
		expect(p.store.getProposal(proposal.proposalId)?.status).toBe('pending')
		expect(await player(c)).toEqual(ids)
		const selection: OutlineSelection = {
			baseRevisions: base,
			renames: [
				rename,
				{ workId, kind: 'volume', id: home, title: '雨季' },
				{ workId, kind: 'work', id: workId, title: '庭院拾遗' },
			],
			participation: [
				{ workId, volumeId: home, participatesInAdaptation: false },
				{
					workId,
					chapterIds: [ids[1], ids[3], ids[5]],
					participatesInAdaptation: true,
				},
			],
			moves: [
				{ workId, kind: 'chapter', id: ids[5], afterId: ids[1] },
				{ workId, kind: 'chapter', id: ids[3], afterId: ids[5] },
			],
		}
		await h.call('workflow.outline.draft', {
			workId,
			itemId: review.itemId,
			selection,
		})
		const applied = await h.call('session.proposal.resolve', {
			...proposal,
			selection,
		})
		expect(applied.receipt.writes).toContainEqual({
			kind: 'outline',
			id: workId,
			revision: base[0].outlineRevision + 1,
		})
		await h.restart()
		const now = await h.call('workflow.outline.get', { workId })
		expect(now.chapters.map((ch) => ch.chapterId)).toEqual([
			ids[0],
			ids[1],
			ids[5],
			ids[3],
			ids[2],
			ids[4],
		])
		expect(now.volumes[0].title).toBe('雨季')
		expect(now.works[0].title).toBe('庭院拾遗')
		expect(now.chapters[2].title).toBe('庭院终章')
		expect(now.original).toEqual(before.original)
		expect(now.draft).toBeNull()
		expect(now.adaptationCount).toBe(3)
		expect(now.firstChapterId).toBe(ids[1])
		const included = [ids[1], ids[5], ids[3]]
		expect(now.playerChapterIds).toEqual(included)
		expect(await player(c)).toEqual(included)
		expect(
			(await h.call('crew.chapters', { workId })).rows.map(
				(ch) => ch.chapterId,
			),
		).toEqual(included)
		await expect(
			h.call('workflow.chapter.retry', { workId, chapterId: ids[0] }),
		).rejects.toThrow()
		await expect(
			h.call('workflow.chapter.setPriority', {
				workId,
				chapterId: ids[0],
				expectedRevision: 1,
				priority: true,
			}),
		).rejects.toThrow()
		const sources = await h.call('bibleAssets.sourcePage', {
			workId,
			query: '石桥',
		})
		expect(sources.items).toHaveLength(6)
		expect(sources.items[0].chapterId).toBe(ids[0])
		const stage = await h.call('workflow.stage.get', { workId })
		expect(stage.stages.map((s) => s.stepId)).toEqual([
			'import',
			'outline',
			'illustrations',
			'style',
			'characters',
			'first_chapter',
			'production',
		])
		expect(stage.stages.map((s) => s.order)).toEqual([0, 1, 2, 3, 4, 5, 6])
		expect(stage.stages[1]).toMatchObject({
			status: 'completed',
			results: [{ id: workId, revision: now.baseRevisions[0].outlineRevision }],
		})
		expect(stage.stages[1].editable).toContain('participation')
		expect(stage.stages[2]).toMatchObject({
			applicable: false,
			status: 'skipped',
			results: [],
		})
		const count = () =>
			p.database
				.prepare(
					'SELECT count(*) AS n FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL',
				)
				.get(workId)?.n
		const executions = count()
		await revise(h, workId, {
			baseRevisions: now.baseRevisions,
			participation: [
				{ workId, chapterId: ids[0], participatesInAdaptation: true },
			],
		})
		expect(await player(c)).toEqual([ids[0], ...included])
		expect(count()).toBe(executions)
		expect(
			(await h.call('workflow.outline.get', { workId })).firstChapterId,
		).toBe(ids[0])
		expect(
			(await h.call('canvas.get', { workId, kind: 'outline' })).confirmed,
		).toBe(true)
		expect(
			p.database
				.prepare(
					"SELECT count(*) AS n FROM workflow_gate WHERE step_id='outline'",
				)
				.get()?.n,
		).toBe(1)
		expect(
			(await h.call('bibleAssets.sourcePage', { workId, query: '石桥' })).items,
		).toEqual(sources.items)
	})
})

it('S15 / R:599：原段拆章、相邻合章、卷界变更、六卷检索和跨卷出处复用；旧会话保留后继', async () => {
	await imported(async (c) => {
		const { p, h, workId } = c
		const review = await prepare(c)
		const start = await h.call('workflow.outline.get', { workId })
		const ids = start.chapters.map((ch) => ch.chapterId)
		const reader = {
			workId,
			role: 'writer' as const,
			anchorKind: 'chapter' as const,
		}
		const old = await h.call('session.open', { ...reader, anchorId: ids[0] })
		const data = await h.call('bibleAssets.sourcePage', {
			workId,
			chapterId: ids[0],
		})
		const split = data.items.find((row) => row.text === '她推开木门。')
		if (!split) throw new Error('原书段落缺失')
		const command = bindDecision(review.decisionRef, {
			baseRevisions: start.baseRevisions,
			changes: [
				{
					workId,
					kind: 'split',
					chapterId: ids[0],
					newChapterId: 'bridge-tail',
					title: '石桥之后',
					before: split.citation,
				},
			],
		})
		const bad = bindDecision(review.decisionRef, {
			baseRevisions: start.baseRevisions,
			changes: [
				{ workId, kind: 'merge', chapterId: ids[0], nextChapterId: ids[2] },
			],
		})
		await expect(h.call('session.proposal.resolve', bad)).rejects.toThrow()
		await h.call('session.proposal.resolve', command)
		const bySource = () =>
			h.call('source.resolveCitation', { workId, citation: split.citation })
		expect((await bySource()).highlights[0]).toMatchObject({
			chapterId: 'bridge-tail',
			paragraphId: 'p0001',
			excerpt: split.text,
			anchor: split.anchor,
		})
		expect(
			(
				await h.call('session.get', {
					workId,
					sessionId: old.session.sessionId,
				})
			).session.redirect?.successorIds,
		).toEqual([ids[0], 'bridge-tail'])
		const tail = await h.call('session.open', {
			...reader,
			anchorId: 'bridge-tail',
		})
		const directory = () => h.call('workflow.outline.get', { workId })
		const edits: NonNullable<OutlineSelection['changes']> = [
			{
				workId,
				kind: 'merge',
				chapterId: ids[0],
				nextChapterId: 'bridge-tail',
			},
		]
		for (const [i, id] of ids.slice(1).entries())
			edits.push({
				workId,
				kind: 'splitVolume',
				chapterId: id,
				volumeId: `part-${i + 2}`,
				title: `雨季第${i + 2}卷`,
			})
		await revise(h, workId, {
			baseRevisions: (await directory()).baseRevisions,
			changes: edits,
		})
		expect(
			(
				await h.call('session.get', {
					workId,
					sessionId: tail.session.sessionId,
				})
			).session.redirect?.successorIds,
		).toEqual([ids[0]])
		expect((await bySource()).highlights[0]).toMatchObject({
			chapterId: ids[0],
			excerpt: split.text,
			anchor: split.anchor,
		})
		const six = await directory()
		expect(six.volumes).toHaveLength(6)
		const hits = (
			await h.call('bibleAssets.sourcePage', {
				workId,
				query: '石桥',
				scope: 'series',
			})
		).items
		expect(hits.map((r) => r.volumeId)).toEqual(
			six.volumes.map((v) => v.volumeId),
		)
		const last = hits[5]
		const returnRoute = {
			view: 'session',
			workId,
			sessionId: old.session.sessionId,
		}
		const source = await h.call('source.resolveCitation', {
			workId,
			citation: last.citation,
			returnRoute,
		})
		expect(source.returnRoute).toEqual(returnRoute)
		expect(source.highlights[0]).toMatchObject({
			volumeId: 'part-6',
			excerpt: '第六座石桥。',
			anchor: last.anchor,
		})
		await revise(h, workId, {
			baseRevisions: six.baseRevisions,
			changes: [
				{
					workId,
					kind: 'mergeVolumes',
					volumeId: 'part-5',
					nextVolumeId: 'part-6',
				},
				{ workId, kind: 'moveBoundary', volumeId: 'part-5', chapterId: ids[5] },
			],
		})
		const moved = await directory()
		expect(moved.chapters.slice(-2).map((ch) => ch.volumeId)).toEqual([
			'part-4',
			'part-5',
		])
		expect(
			(
				await h.call('source.resolveCitation', {
					workId,
					citation: last.citation,
				})
			).highlights[0],
		).toMatchObject({ volumeId: 'part-5', anchor: last.anchor })
		expect(moved.original).toEqual(start.original)
		await expect(
			revise(h, workId, {
				baseRevisions: moved.baseRevisions,
				changes: [{ workId, kind: 'exclude', chapterIds: [ids[1]] }],
			}),
		).rejects.toThrow()
		expect(p.store.listChapters(workId)).toHaveLength(6)
	})
})

it('R:599：仅初始核对允许删除和恢复划分；删除章有空后继，原文和原始划分仍能回查', async () => {
	await imported(async (c) => {
		const { h, workId } = c
		const item = await prepare(c)
		const before = await h.call('workflow.outline.get', { workId })
		const ids = before.chapters.map((ch) => ch.chapterId)
		const { session } = await h.call('session.open', {
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: ids[4],
		})
		const result = await h.call(
			'session.proposal.resolve',
			bindDecision(item.decisionRef, {
				baseRevisions: before.baseRevisions,
				changes: [
					{
						workId,
						kind: 'splitVolume',
						chapterId: ids[2],
						volumeId: 'extra',
						title: '第二卷',
					},
					{ workId, kind: 'excludeVolume', volumeId: 'extra' },
					{ workId, kind: 'restoreOriginal' },
					{ workId, kind: 'exclude', chapterIds: [ids[3], ids[4]] },
				],
			}),
		)
		expect(result.receipt.status).toBe('held')
		const final = await h.call('workflow.outline.get', { workId })
		expect(final.original).toEqual(before.original)
		expect(final.chapters.map((ch) => ch.chapterId)).toEqual([
			ids[0],
			ids[1],
			ids[2],
			ids[5],
		])
		expect(
			(await h.call('session.get', { workId, sessionId: session.sessionId }))
				.session.redirect,
		).toEqual({ oldLabel: before.chapters[4].title, successorIds: [] })
		expect(
			(await h.call('bibleAssets.sourcePage', { workId, query: '石桥' })).items,
		).toHaveLength(6)
	})
})

it('共享卷变更必须同时具备全部基版；任一冲突都不写，完整提交后作品和实际顺序同版回读', async () => {
	await replayScenario(async (h, p) => {
		const workId = workA
		await p.write(projectFiles.volume(volumeId), {
			...volume,
			formatVersion,
			workIds: [workId, workB],
		})
		await p.write(projectFiles.work(volumeId, workB), {
			...work,
			formatVersion,
			workId: workB,
			chapterIds: [],
		})
		p.store.upsertWork({ volumeId, workId: workB, title: '同卷第二作' })
		await h.call('crew.start', { workId })
		await h.idle()
		await h.call('crew.stop', { workId })
		const review = await h.item()
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		const change: OutlineSelection = {
			baseRevisions,
			renames: [{ workId, id: volumeId, kind: 'volume', title: '共享新卷名' }],
			moves: [{ workId: workB, id: workB, kind: 'work', afterId: null }],
		}
		for (const bases of [
			baseRevisions.filter((r) => r.workId === workId),
			baseRevisions.map((r) =>
				r.workId === workB
					? { ...r, outlineRevision: r.outlineRevision + 1 }
					: r,
			),
		]) {
			await expect(
				h.call(
					'session.proposal.resolve',
					bindDecision(review.decisionRef, { ...change, baseRevisions: bases }),
				),
			).rejects.toThrow()
			expect((await p.read(projectFiles.volume(volumeId))).title).toBe(
				volume.title,
			)
			expect(
				(await h.call('workflow.outline.get', { workId })).baseRevisions,
			).toEqual(baseRevisions)
		}
		const applied = await h.call(
			'session.proposal.resolve',
			bindDecision(review.decisionRef, change),
		)
		expect(
			applied.receipt.writes
				.filter((w) => w.kind === 'outline')
				.map((w) => w.id)
				.sort(),
		).toEqual([workId, workB].sort())
		expect(
			applied.receipt.writes.filter((w) => w.kind === 'gate_part'),
		).toEqual([
			{
				kind: 'gate_part',
				id: review.partId,
				revision: review.decisionRef.resultRevision,
			},
		])
		expect((await p.read(projectFiles.volume(volumeId))).workIds).toEqual([
			workB,
			workId,
		])
		expect(
			(await h.call('workflow.outline.get', { workId })).works.map(
				(w) => w.workId,
			),
		).toEqual([workB, workId])
	})
})

it('B05 / C10 / C19 / R:600：插图取舍是目录组的子项，必须包含全部原图，出处可查且无虚构使用场次', async () => {
	await imported(async (c) => {
		const { h, p, workId } = c
		await h.call('crew.start', { workId })
		await h.idle()
		const root = await h.item(workId)
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		await h.call(
			'session.proposal.resolve',
			bindDecision(root.decisionRef, { baseRevisions }),
		)
		await h.idle()
		const images = await h.item(workId)
		expect(images.itemId).toBe(root.itemId)
		expect(images.partId).not.toBe(root.partId)
		expect(images.decisionRef.decisionKind).toBe('screen_illustrations')
		const canvas = await h.call('canvas.get', { workId, itemId: images.itemId })
		const list = canvas.illustrations ?? []
		expect(list).toHaveLength(2)
		for (const row of list) {
			expect(row.sceneIds).toEqual([])
			if (!row.citation) throw new Error('没有原书插图的真实出处')
			const location = await h.call('source.resolveCitation', {
				workId,
				citation: row.citation,
			})
			expect(location.highlights[0].chapterId).toBe(row.chapterId)
			expect(location.highlights[0].excerpt).toContain('石桥')
		}
		const choices = list.map((row) => ({
			illustrationId: row.illustrationId,
			keep: false,
			category: '场景参考',
			note: '不是角色立绘',
			use: '不采用',
		}))
		await expect(
			h.call(
				'session.proposal.resolve',
				bindDecision(images.decisionRef, { illustrations: choices.slice(1) }),
			),
		).rejects.toThrow()
		await h.call('crew.stop', { workId })
		const { receipt } = await h.call(
			'session.proposal.resolve',
			bindDecision(images.decisionRef, { illustrations: choices }),
		)
		expect(receipt.acceptedSelection).toEqual({ illustrations: choices })
		const saved = (
			await h.call('canvas.get', { workId, kind: 'illustrations' })
		).illustrations
		expect(
			saved?.map((i) => [i.keep, i.category, i.note, i.screenedBy]),
		).toEqual(choices.map(() => [false, '场景参考', '不是角色立绘', 'user']))
		expect(
			p.database.prepare('SELECT count(*) AS n FROM workflow_gate').get()?.n,
		).toBe(1)
	}, true)
})

it('B04 / B05：全自动不停下但仍制作并采用画风、无看图结果时原图保留待核对，关闭人工开关不跳过生产', async () => {
	await imported(async ({ h, p, workId }) => {
		await authorChapters(p, workId)
		const home = p.store.getWork(workId)?.volumeId
		if (!home) throw new Error('无导入分卷')
		await prepareVisualResult({ project: p, workId, volumeId: home })
		const plan = await h.call('workflow.applyPreset', {
			workId,
			preset: 'full_auto',
		})
		expect(Object.values(plan.manualChecks)).toEqual([
			false,
			false,
			false,
			false,
			false,
		])
		await h.call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				...noChapterModel,
				{
					stepId: 'outline',
					role: 'archivist',
					enabled: true,
					gate: 'auto',
					confirmIllustrations: false,
				},
				{
					stepId: 'first_chapter_visual',
					role: 'painter',
					enabled: true,
					gate: 'auto',
					confirmCharacters: false,
				},
				{
					stepId: 'ch1_playtest',
					role: 'producer',
					enabled: true,
					gate: 'auto',
				},
			],
		})
		await h.call('crew.start', { workId })
		expect((await h.idle()).entries[0].state).toBe('done')
		const all = (await h.call('canvas.get', { workId, kind: 'illustrations' }))
			.illustrations
		expect(all?.map((i) => [i.keep, i.screenedBy, i.category, i.note])).toEqual(
			[
				[true, undefined, '未分类', ''],
				[true, undefined, '未分类', ''],
			],
		)
		expect(
			p.store.getAsset(workId, 'main_visual')?.currentContent?.contentId,
		).toBeTruthy()
		expect(p.store.listProposals(workId)).toHaveLength(0)
		expect((await h.call('crew.items', { workId })).actionableCount).toBe(0)
		expect(
			(await h.call('workflow.stage.get', { workId })).stages[5].results,
		).toHaveLength(1)
	}, true)
})

it('R:601：明确放弃初始核对只撤掉本次事项、草稿和等待制作，不删除原始工程', async () => {
	await imported(async (c) => {
		const { h, workId, p } = c
		const item = await prepare(c)
		const input = await h.call('workflow.outline.get', { workId })
		await h.call('workflow.outline.draft', {
			workId,
			itemId: item.itemId,
			selection: {
				baseRevisions: input.baseRevisions,
				renames: [
					{
						workId,
						kind: 'chapter',
						id: input.chapters[0].chapterId,
						title: '未提交的修改',
					},
				],
			},
		})
		await h.restart()
		expect(
			(await h.call('workflow.outline.get', { workId })).draft?.renames,
		).toHaveLength(1)
		const { receipt } = await h.call('session.proposal.resolve', {
			...bindDecision(item.decisionRef),
			decision: 'reject',
		})
		expect(receipt).toMatchObject({
			status: 'rejected',
			remainingItemIds: [],
			executionIds: [],
		})
		const queue = await h.restart()
		expect(queue.entries[0]).toMatchObject({
			manualStop: true,
			productionRequested: false,
			eligible: false,
			resumeRefs: [],
		})
		expect(
			(await h.call('crew.item', { workId, itemId: item.itemId })).status,
		).toBe('resolved')
		expect((await h.call('workflow.outline.get', { workId })).draft).toBeNull()
		expect(p.store.getChapter(workId, input.chapters[0].chapterId)?.title).toBe(
			input.chapters[0].title,
		)
		expect(
			p.database
				.prepare(
					"SELECT status FROM task_execution WHERE task_kind='production' AND started_at IS NULL",
				)
				.all(),
		).toEqual([{ status: 'superseded' }])
	})
})

it('C08：跳过原第一章，首章试玩与实际发布都按第一篇参与改编的正文，玩家与原书各读自己的目录', async () => {
	await imported(async (c) => {
		const { h, workId, p } = c
		await authorChapters(p, workId)
		await prepareVisualResult({
			project: p,
			workId,
			volumeId: p.store.getWork(workId)?.volumeId ?? '',
		})
		await h.call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				...noChapterModel,
				{
					stepId: 'first_chapter_visual',
					role: 'painter',
					enabled: true,
					gate: 'auto',
				},
			],
		})
		const item = await prepare(c)
		const { baseRevisions, chapters } = await h.call('workflow.outline.get', {
			workId,
		})
		const ids = chapters.map((ch) => ch.chapterId)
		await h.call(
			'session.proposal.resolve',
			bindDecision(item.decisionRef, {
				baseRevisions,
				participation: [
					{ workId, chapterId: ids[0], participatesInAdaptation: false },
				],
			}),
		)
		await h.call('crew.resume', { workId })
		await h.idle()
		const play = await h.item(workId)
		expect(play.decisionRef).toMatchObject({
			decisionKind: 'playtest',
			target: { chapterId: ids[1] },
		})
		expect(
			(await h.call('workflow.stage.get', { workId })).stages[5].results,
		).toMatchObject([{ chapterId: ids[1] }])
		expect(p.store.getChapter(workId, ids[0])?.published).toBe(false)
		expect(p.store.getChapter(workId, ids[1])?.published).toBe(true)
		expect(
			p.database
				.prepare(
					"SELECT count(*) AS n FROM task_execution WHERE json_extract(input_ref,'$.chapterId')=?",
				)
				.get(ids[0])?.n,
		).toBe(0)
		expect(await player(c)).toEqual(ids.slice(1))
		expect(
			(await h.call('workflow.outline.get', { workId })).chapters.map(
				(c) => c.chapterId,
			),
		).toEqual(ids)
		expect(
			(await h.call('bibleAssets.sourcePage', { workId, chapterId: ids[0] }))
				.items.length,
		).toBeGreaterThan(0)
	})
})

it.each([false, true])(
	'B05 / C10：资料员原工具的真实保留／淘汰、类别与说明进入本次门禁，人工决定不被旧工具文件覆盖（人工=%s）',
	async (manual) => {
		await imported(
			async ({ h, p, workId }) => {
				const volumeId = p.store.getWork(workId)?.volumeId
				if (!volumeId) throw new Error('缺少实际卷。')
				await prepareVisualResult({ project: p, workId, volumeId })
				await h.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						...noChapterModel,
						{
							stepId: 'outline',
							role: 'archivist',
							enabled: true,
							gate: 'auto',
							confirmIllustrations: manual,
						},
					],
				})
				await h.call('crew.start', { workId })
				await h.idle()
				const list = async () =>
					(await h.call('canvas.get', { workId, kind: 'illustrations' }))
						.illustrations ?? []
				const actions = p.store
					.listProposals(workId)
					.filter((p) =>
						p.actionKind.startsWith('source_screen_illustrations:'),
					)
				expect(actions.map((a) => a.actionKind).sort()).toEqual([
					'source_screen_illustrations:assign',
					'source_screen_illustrations:reject',
				])
				expect(actions.every((a) => a.status === 'executed')).toBe(true)
				const original = await list()
				expect(
					original.map((i) => [i.keep, i.category, i.note, i.screenedBy]),
				).toEqual([
					[true, 'location', '庭院石桥', 'archivist'],
					[false, 'other', '非正文装饰', 'archivist'],
				])
				if (manual) {
					const step = await h.item(workId)
					expect(step.decisionRef.decisionKind).toBe('screen_illustrations')
					const choices = original.map((i) => ({
						illustrationId: i.illustrationId,
						keep: !i.keep,
						category: '角色参考',
						note: '本人改选',
						use: '创作参考',
					}))
					await h.call(
						'session.proposal.resolve',
						bindDecision(step.decisionRef, { illustrations: choices }),
					)
					await h.idle()
					expect(
						(await list()).map((i) => [
							i.keep,
							i.category,
							i.note,
							i.screenedBy,
						]),
					).toEqual([
						[false, '角色参考', '本人改选', 'user'],
						[true, '角色参考', '本人改选', 'user'],
					])
				}
				expect((await h.item(workId)).decisionRef.decisionKind).toBe(
					'choose_style',
				)
				const final = await list()
				await h.restart()
				expect(await list()).toEqual(final)
			},
			true,
			true,
		)
	},
)
