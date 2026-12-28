import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	CommandOutput,
	OutlineSelection,
} from '../../../packages/creator/src/contract'
import { createSourceEditVolumesTool } from '../../../packages/creator/src/crew/tools/source/edit-volumes'
import { readOutline } from '../../../packages/creator/src/domain/outline'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { snapshot } from '../../../packages/creator/src/domain/publication'
import {
	bindDecision,
	crewHarness,
	type Harness,
	replayScenario,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	artTransport,
	assistant,
	chapterId,
	pending,
	plan,
	scene,
	sceneId,
	start,
	upload,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const other = 'ch-2'
const merge = [
	{ workId, chapterId, kind: 'merge' as const, nextChapterId: other },
]
const catalog = (h: Harness) => h.call('workflow.outline.get', { workId })
const releases = (h: Harness) =>
	Promise.all(
		[chapterId, other].map((id) =>
			h.call('workflow.publication', { workId, chapterId: id }),
		),
	)

function offlineTurn(n: number, raw: string) {
	const last = JSON.parse(raw).messages.at(-1)
	if (raw.includes('# 编剧（Writer）')) {
		const end = JSON.stringify(last).includes('p0002:') ? 'p0002' : 'p0001'
		return textSse(`scene 旧桥\nsource p0001-${end}\n\n: 桥下的灯火。 #aaaa`)
	}
	if (last.role !== 'tool' && JSON.stringify(last).includes('review_submit'))
		return kernelSse('review_submit', {
			chapterId,
			verdict: 'pass',
			summary: '符合原文。',
			issues: [],
		})
	return assistant(n, raw)
}
async function produce(h: Harness, p: DomainProject) {
	await plan(h, p, { paint: false })
	const { steps } = await h.call('workflow.get', { workId })
	await h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: steps.map(({ stepId, role, enabled, gate }) => ({
			stepId,
			role,
			gate,
			enabled: stepId === 'chapter_write' || enabled,
		})),
	})
	const queue = await start(h)
	expect(queue.entries.find((e) => e.workId === workId)?.state).toBe('done')
	const saved = await releases(h)
	expect(saved.map((s) => s.playable)).toEqual([true, true])
	return saved
}
async function publishedAgain(
	h: Harness,
	p: DomainProject,
	batchId: string,
	id: string,
	end: string,
) {
	const { targets } = await h.call('crew.rework.get', { workId, batchId })
	const release = await h.call('workflow.publication', {
		workId,
		chapterId: id,
	})
	expect(targets).toMatchObject([
		{
			targetId: id,
			status: 'success',
			outputRef: release.publicationId,
			candidateIds: [],
		},
	])
	expect(release.playable).toBe(true)
	expect(release.chapterRevision).toBe(p.store.getChapter(workId, id)?.revision)
	expect(snapshot(p.database, workId, id)?.scene.script).toContain(
		`source p0001-${end}`,
	)
	return release
}

async function draft(
	h: Harness,
	outline: OutlineSelection,
	ownerId = 'outline',
) {
	const { workId, outlineRevision } = outline.baseRevisions[0]
	const { draft } = await h.call('crew.draft.put', {
		workId,
		kind: 'review',
		ownerId,
		baseRevision: outlineRevision,
		content: { outline },
	})
	return { workId, draftId: draft.draftId }
}
async function review(h: Harness, outline: OutlineSelection) {
	const key = await draft(h, outline)
	const impact = await h.call('workflow.stage.preview', key)
	return { impact, apply: { ...key, impactRef: impact.impactRef } }
}
async function denyApproval(h: Harness, outline: OutlineSelection) {
	const { itemId } = await h.call('workflow.outline.propose', { workId })
	const { decisionRef } = await h.call('crew.item', { workId, itemId })
	if (!decisionRef) throw new Error('未生成目录提案')
	await expect(
		h.call('session.proposal.resolve', bindDecision(decisionRef, outline)),
	).rejects.toThrow('请先预览')
}
it('72：已制作的调序与参与范围不能直接批准或借用别的回看项；只处理已消费的前章', () =>
	replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const { baseRevisions } = await catalog(h)
			const move: OutlineSelection = {
				baseRevisions,
				moves: [{ workId, kind: 'chapter', id: other, afterId: null }],
			}
			await denyApproval(h, move)
			await expect(
				h.call('workflow.stage.preview', await draft(h, move, 'illustrations')),
			).rejects.toThrow()
			const { impact, apply } = await review(h, move)
			expect(impact.targets).toMatchObject([
				{ originalId: other, actualId: other, steps: ['continuity'] },
			])
			expect(impact.sceneIds).toEqual([])
			expect(impact.assetIds).toEqual([])
			await expect(
				h.call('workflow.stage.apply', { ...apply, impactRef: 'wrong' }),
			).rejects.toThrow('重新预览')
			expect((await catalog(h)).playerChapterIds).toEqual([chapterId, other])
			const calls = h.requests.length
			const moved = await h.call('workflow.stage.apply', apply)
			expect(moved.executions).toMatchObject([
				{ inputRef: { chapterId: other } },
			])
			expect(moved.batchIds).toHaveLength(1)
			await h.idle()
			expect(
				(
					await h.call('crew.rework.get', {
						workId,
						batchId: moved.batchIds[0],
					})
				).targets,
			).toMatchObject([{ targetId: other, status: 'success' }])
			expect(h.requests).toHaveLength(calls + 2)
			const writer = p.store
				.listSessions(workId, { role: 'writer', anchorKind: 'chapter' })
				.find((s) => s.anchorId === other)
			expect(writer?.progress?.validatedOutputRef).toMatchObject({
				chapterId: other,
				revision: saved[1].chapterRevision + 1,
			})
			expect(writer?.progress?.contextChapterId).toBeUndefined()
			const next = await catalog(h)
			expect(next.playerChapterIds).toEqual([other, chapterId])
			const participation = {
				baseRevisions: next.baseRevisions,
				participation: [
					{ workId, chapterId: other, participatesInAdaptation: false },
				],
			}
			await denyApproval(h, participation)
			const remove = await review(h, participation)
			expect(remove.impact.targets.map((t) => t.originalId)).toEqual([other])
			expect(remove.impact.targets[0].steps).toContain('chapter_publish')
			await h.call('workflow.stage.apply', remove.apply)
			const excluded = await catalog(h)
			expect(excluded.playerChapterIds).toEqual([chapterId])
			expect(excluded.chapters).toHaveLength(2)
			const include = await review(h, {
				baseRevisions: excluded.baseRevisions,
				participation: [
					{ workId, chapterId: other, participatesInAdaptation: true },
				],
			})
			expect(include.impact.targets.map((t) => t.originalId)).toEqual([other])
			await h.call('workflow.stage.apply', include.apply)
			expect((await catalog(h)).playerChapterIds).toEqual([other, chapterId])
			expect(await releases(h)).toEqual(saved)
		},
		() => ({ offlineTurn }),
	))

it('72：两章交付后按实际后继合章再拆章，旧发布均可读，新章不继承发布，原段跟随实际归属', () =>
	replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const old = await catalog(h)
			const before = old.chapters[1].citation
			if (!before) throw new Error('缺少第二章出处')
			const where = async () =>
				(await h.call('source.resolveCitation', { workId, citation: before }))
					.highlights[0]
			const selection = { baseRevisions: old.baseRevisions, changes: merge }
			await denyApproval(h, selection)
			const { impact, apply } = await review(h, selection)
			expect(impact.successorMap).toEqual([
				{ originalId: chapterId, successorId: chapterId },
				{ originalId: other, successorId: chapterId },
			])
			expect(impact.targets.map((t) => [t.originalId, t.actualId])).toEqual([
				[chapterId, chapterId],
				[other, chapterId],
			])
			for (const t of impact.targets) {
				expect(t.steps).toEqual(
					expect.arrayContaining(['chapter_write', 'chapter_publish']),
				)
				expect(t.steps).not.toContain('chapter_direct')
				expect(t.steps).not.toContain('chapter_paint')
			}
			expect(impact.sceneIds.length).toBeGreaterThan(0)
			expect(impact.assetIds).toEqual([])
			expect(await where()).toMatchObject({
				chapterId: other,
				paragraphId: 'p0001',
			})
			expect((await catalog(h)).chapters).toEqual(old.chapters)
			await h.call('crew.stop', { workId })
			const calls = h.requests.length
			const result = await h.call('workflow.stage.apply', apply)
			expect(result.batchIds).toHaveLength(1)
			expect(result.executions).toMatchObject([
				{
					batchId: result.batchIds[0],
					status: 'held',
					inputRef: {
						chapterId,
						inputChapterRevision: old.chapters[0].revision + 1,
					},
				},
			])
			expect(await where()).toMatchObject({ chapterId, paragraphId: 'p0002' })
			const joined = await catalog(h)
			expect(joined.chapters).toMatchObject([
				{
					chapterId,
					paragraphCount: 2,
					revision: old.chapters[0].revision + 1,
					published: true,
				},
			])
			expect(joined.playerChapterIds).toEqual([chapterId])
			expect(joined.original).toEqual(old.original)
			expect(
				(await h.call('canvas.get', { workId, kind: 'outline' })).items.map(
					(c) => c.chapterId,
				),
			).toEqual([chapterId])
			expect(await releases(h)).toEqual(saved)
			expect(h.requests).toHaveLength(calls)
			await h.call('crew.resume', { workId })
			await h.idle()
			const merged = await publishedAgain(
				h,
				p,
				result.batchIds[0],
				chapterId,
				'p0002',
			)
			expect(merged.publicationId).not.toBe(saved[0].publicationId)
			expect(await releases(h)).toEqual([merged, saved[1]])
			expect(h.requests).toHaveLength(calls + 2)
			const current = await catalog(h)
			const split: OutlineSelection = {
				baseRevisions: current.baseRevisions,
				changes: [
					{
						workId,
						chapterId,
						kind: 'split',
						before,
						newChapterId: 'bridge',
						title: '新桥',
					},
				],
			}
			await denyApproval(h, split)
			const next = await review(h, split)
			expect(next.impact.successorMap).toEqual([
				{ originalId: chapterId, successorId: chapterId },
				{ originalId: chapterId, successorId: 'bridge' },
			])
			expect(next.impact.targets.map((t) => t.actualId)).toEqual([
				chapterId,
				'bridge',
			])
			await h.call('crew.stop', { workId })
			const divided = await h.call('workflow.stage.apply', next.apply)
			expect(divided.batchIds).toHaveLength(2)
			expect(divided.executions).toMatchObject([
				{
					batchId: divided.batchIds[0],
					status: 'held',
					inputRef: {
						chapterId,
						inputChapterRevision: current.chapters[0].revision + 1,
					},
				},
				{
					batchId: divided.batchIds[1],
					status: 'held',
					inputRef: { chapterId: 'bridge', inputChapterRevision: 1 },
				},
			])
			expect(await where()).toMatchObject({
				chapterId: 'bridge',
				paragraphId: 'p0001',
			})
			expect((await catalog(h)).chapters).toMatchObject([
				{
					chapterId,
					revision: current.chapters[0].revision + 1,
					paragraphCount: 1,
				},
				{
					chapterId: 'bridge',
					paragraphCount: 1,
					published: false,
					revision: 1,
				},
			])
			expect(await releases(h)).toEqual([merged, saved[1]])
			expect(snapshot(p.database, workId, 'bridge')).toBeUndefined()
			await h.call('crew.resume', { workId })
			await h.idle()
			const left = await publishedAgain(
				h,
				p,
				divided.batchIds[0],
				chapterId,
				'p0001',
			)
			const right = await publishedAgain(
				h,
				p,
				divided.batchIds[1],
				'bridge',
				'p0001',
			)
			expect(left.publicationId).not.toBe(merged.publicationId)
			expect(right.publicationId).not.toBe(left.publicationId)
			expect(await releases(h)).toEqual([left, saved[1]])
			expect(h.requests).toHaveLength(calls + 6)

			const retired = p.store.getChapter(workId, other)
			expect(retired?.published).toBe(true)
			const { sessionId } = p.store.createSession({
				workId,
				role: 'archivist',
				anchorKind: 'work',
				anchorId: workId,
				title: '调整章节顺序',
				origin: 'user',
			})
			const tool = createSourceEditVolumesTool({
				project: p,
				workId,
				volumeId,
				sessionId,
				role: 'archivist',
			})
			const reordered = await tool.execute('reorder', {
				action: 'reorder_chapters',
				chapterOrder: ['bridge', chapterId],
			})
			expect(reordered.details).toMatchObject({
				ok: true,
				affectedChapterIds: ['bridge', chapterId],
			})
			expect((await catalog(h)).chapters).toMatchObject([
				{ chapterId: 'bridge', seq: 1 },
				{ chapterId, seq: 2 },
			])
			const moved = await tool.execute('move', {
				action: 'move_chapter',
				chapterId: 'bridge',
				targetVolumeId: volumeId,
				targetSeq: 3,
			})
			expect(moved.details).toMatchObject({ ok: true })
			expect((await catalog(h)).chapters).toMatchObject([
				{ chapterId, seq: 1 },
				{ chapterId: 'bridge', seq: 2 },
			])
			expect(p.store.getChapter(workId, other)).toEqual(retired)
			expect(await releases(h)).toEqual([left, saved[1]])
		},
		() => ({ offlineTurn }),
	))

it('72：合章重启只对存续章新修订派一个实际审校任务', async () => {
	let entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
	await replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const old = await catalog(h)
			const req = {
				workId,
				actionKind: 're_review_chapter' as const,
				targets: [other, chapterId],
				reason: '核对旧桥的出处',
			}
			const preview = await h.call('crew.rework.preview', req)
			const { batchId } = await h.call('crew.rework.propose', {
				...req,
				previewRef: preview.previewRef,
				start: true,
			})
			if (!batchId) throw new Error('未建立审校批次')
			let restarted: string, delivered: string
			try {
				await entered.promise
				expect(
					(await h.call('crew.rework.get', { workId, batchId })).targets,
				).toMatchObject([
					{ targetId: other, status: 'running' },
					{ targetId: chapterId, status: 'queued' },
				])
				const { impact, apply } = await review(h, {
					baseRevisions: old.baseRevisions,
					changes: merge,
				})
				expect(impact.affectedTasks).toMatchObject([
					{ batchId, status: 'running', inputRef: { chapterId: other } },
				])
				await expect(h.call('workflow.stage.apply', apply)).rejects.toThrow(
					'仅有在途影响',
				)
				const receipt = await h.call('workflow.stage.apply', {
					...apply,
					choice: 'restart_new',
				})
				expect(receipt.batchIds).toHaveLength(2)
				restarted = receipt.batchIds[0]
				delivered = receipt.batchIds[1]
				expect(receipt.executions).toMatchObject([
					{
						batchId: restarted,
						inputRef: {
							chapterId,
							inputChapterRevision: old.chapters[0].revision + 1,
						},
					},
					{
						batchId: delivered,
						inputRef: {
							chapterId,
							inputChapterRevision: old.chapters[0].revision + 1,
						},
					},
				])
				expect(await releases(h)).toEqual(saved)
			} finally {
				release.resolve()
			}
			await h.idle()
			expect(
				(await h.call('crew.rework.get', { workId, batchId })).targets,
			).toMatchObject([
				{ targetId: other, status: 'stopped' },
				{ targetId: chapterId, status: 'stopped' },
			])
			expect(
				(await h.call('crew.rework.get', { workId, batchId: restarted }))
					.targets,
			).toMatchObject([{ targetId: chapterId, status: 'success' }])
			const merged = await publishedAgain(h, p, delivered, chapterId, 'p0002')
			expect(await releases(h)).toEqual([merged, saved[1]])
		},
		() => {
			entered = Promise.withResolvers<void>()
			release = Promise.withResolvers<void>()
			return {
				offlineTurn,
				beforeModel: async (_, role) => {
					if (role === 'reviewer') {
						entered.resolve()
						await release.promise
					}
				},
			}
		},
	)
})

it('72：分卷游标只访问本页出处，越过长段后仍能读到准确的原段与页尾', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-72-'))
	const host = createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	try {
		const sourcePath = join(root, '桥.txt')
		await writeFile(
			sourcePath,
			[
				'第一章 老桥',
				'远处的灯。',
				'第二章 过桥',
				`${'雨'.repeat(24000)}。`,
				'第三章 新桥',
				'有人回望。',
				'推开门。',
			].join('\n\n'),
		)
		const book = (await host.registry.run(
			'import.file',
			{ sourcePath, title: '桥', folder: root },
			new AbortController().signal,
		)) as CommandOutput<'import.file'>
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		const { workId, projectDir } = book
		const p = await DomainProject.open(projectDir)
		const h = crewHarness(root, 'record', new Map([[workId, p]]))
		try {
			const old = await h.call('workflow.outline.get', { workId })
			expect(old.chapters).toHaveLength(3)
			const [, second, last] = old.chapters
			const { apply } = await review(h, {
				baseRevisions: old.baseRevisions,
				changes: [
					{
						kind: 'splitVolume',
						workId,
						chapterId: second.chapterId,
						title: '新卷',
						volumeId: 'part-b',
					},
				],
			})
			await h.call('workflow.stage.apply', apply)
			const input = { workId, volumeId: 'part-b', limit: 1 }
			const first = await h.call('workflow.outline.get', input)
			expect(first.total).toBe(2)
			expect(first.nextCursor).toBe('1')
			expect(first.chapters.map((c) => c.chapterId)).toEqual([second.chapterId])
			const query = { ...input, cursor: '1' }
			const page = await h.call('workflow.outline.get', query)
			expect(page.chapters).toMatchObject([
				{
					chapterId: last.chapterId,
					volumeId: 'part-b',
					paragraphCount: 2,
					citation: last.citation,
				},
			])
			expect(page.nextCursor).toBeNull()
			p.database.limits.length = 8192
			expect(() =>
				p.database.prepare('SELECT body FROM source_anchor').all(),
			).toThrow('string or blob too big')
			expect(await readOutline(p, query)).toEqual(page)
			await expect(readOutline(p, { ...input, cursor: '1.5' })).rejects.toThrow(
				'目录位置',
			)
		} finally {
			await h.shutdown()
			p.close()
		}
	} finally {
		await host.shutdown()
		await rm(root, { recursive: true, force: true })
	}
})

it.each(['restart_new', 'finish_old'] as const)(
	'72：合走章在途图 %s，原批次冻结输入和旧发布不被改写',
	async (choice) => {
		let entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>
		await replayScenario(
			async (h, p) => {
				const saved = await produce(h, p)
				const old = await catalog(h)
				const assetId = 'cg-lake'
				pending(p, assetId, other)
				const req = {
					workId,
					actionKind: 'batch_redraw' as const,
					targets: [assetId],
					reason: '桥头落雨',
				}
				const preview = await h.call('crew.rework.preview', req)
				const { batchId } = await h.call('crew.rework.propose', {
					...req,
					previewRef: preview.previewRef,
					start: true,
				})
				if (!batchId) throw new Error('未建立重画批次')
				let restarted: string | undefined, delivered: string
				try {
					await entered.promise
					const { impact, apply } = await review(h, {
						baseRevisions: old.baseRevisions,
						changes: merge,
					})
					expect(impact.affectedTasks).toMatchObject([
						{
							batchId,
							status: 'running',
							inputRef: { assetId, chapterId: other },
						},
					])
					const receipt = await h.call('workflow.stage.apply', {
						...apply,
						choice,
					})
					expect(await releases(h)).toEqual(saved)
					delivered = receipt.batchIds[receipt.batchIds.length - 1]
					const chapterTask = {
						batchId: delivered,
						inputRef: {
							chapterId,
							inputChapterRevision: old.chapters[0].revision + 1,
						},
					}
					if (choice === 'finish_old') {
						expect(receipt.batchIds).toHaveLength(1)
						expect(receipt.executions).toMatchObject([chapterTask])
						expect(receipt.executions[0].inputRef.assetId).toBeUndefined()
					} else {
						expect(receipt.batchIds).toHaveLength(2)
						restarted = receipt.batchIds[0]
						expect(receipt.executions).toMatchObject([
							{
								batchId: restarted,
								inputRef: {
									assetId,
									chapterId,
									inputChapterRevision: old.chapters[0].revision + 1,
								},
							},
							chapterTask,
						])
					}
				} finally {
					release.resolve()
				}
				await h.idle()
				expect(
					(await h.call('crew.rework.get', { workId, batchId })).targets,
				).toMatchObject([
					{
						targetId: assetId,
						status: choice === 'finish_old' ? 'success' : 'stopped',
						inputRef: { chapterId: other },
					},
				])
				if (restarted)
					expect(
						(await h.call('crew.rework.get', { workId, batchId: restarted }))
							.targets,
					).toMatchObject([
						{ targetId: assetId, status: 'success', inputRef: { chapterId } },
					])
				const merged = await publishedAgain(h, p, delivered, chapterId, 'p0002')
				expect(await releases(h)).toEqual([merged, saved[1]])
			},
			(p, _, mode) => {
				entered = Promise.withResolvers<void>()
				release = Promise.withResolvers<void>()
				return {
					offlineTurn,
					imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
					beforeModel: async (_, role) => {
						if (role === 'painter') {
							entered.resolve()
							await release.promise
						}
					},
				}
			},
		)
	},
)

it('72：两章共图时只列移动场的图片，保留其他使用处及两份发布的真实文件', () =>
	replayScenario(
		async (h, p) => {
			const assetId = 'cg-bridge'
			await upload(h, assetId, 'navy')
			await upload(h, 'cg-home', 'teal')
			await scene(
				p,
				'@cg cg-home\n: 庭院。 #aaaa\n@cg cg-bridge\n: 过桥。 #bbbb',
			)
			await scene(p, '@cg cg-bridge\n: 归途。 #cccc', other)
			await plan(h, p, { paint: false })
			expect(
				(await start(h)).entries.find((e) => e.workId === workId)?.state,
			).toBe('done')
			const frozen = async () =>
				Promise.all(
					[chapterId, other].map(async (id) => {
						const current = snapshot(p.database, workId, id)
						if (!current?.publication.playable || !current.assets.length)
							throw new Error('章节未实际发布图片')
						return {
							current,
							bytes: await Promise.all(
								current.assets.map((a) => p.readFile(a.path)),
							),
						}
					}),
				)
			const before = await frozen()
			const { baseRevisions } = await catalog(h)
			const { impact, apply } = await review(h, {
				baseRevisions,
				changes: merge,
			})
			expect(impact.assetIds).toEqual([assetId])
			expect(impact.sceneIds).toEqual([sceneId])
			expect(impact.sharedUses).toEqual([
				{ assetId, uses: [{ chapterId, sceneId, usage: 'cg' }] },
			])
			await expect(
				h.call('workflow.stage.apply', {
					...apply,
					redraw: true,
					targetIds: ['cg-home'],
				}),
			).rejects.toThrow('清单以外')
			await h.call('crew.stop', { workId })
			const receipt = await h.call('workflow.stage.apply', apply)
			expect(receipt.executions).toMatchObject([{ inputRef: { chapterId } }])
			expect(receipt.executions[0].inputRef.assetId).toBeUndefined()
			expect(await frozen()).toEqual(before)
			const calls = h.requests.length
			await h.call('crew.resume', { workId })
			await h.idle()
			await publishedAgain(h, p, receipt.batchIds[0], chapterId, 'p0002')
			expect(h.requests).toHaveLength(calls + 2)
			expect(h.requests[calls]).toContain('输出带段落出处的工作笔记')
			expect(h.requests[calls + 1]).toContain('原文段落范围：p0001-p0002')
			expect(
				p.database
					.prepare('SELECT count(*) AS n FROM asset_attempt WHERE work_id=?')
					.get(workId)?.n,
			).toBe(0)
		},
		() => ({ offlineTurn }),
	))

it('72：拆后原位合回，真实差异为空，不留中间后继、不增修订或派工', () =>
	replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const old = await catalog(h)
			const before = old.chapters[1].citation
			if (!before) throw new Error('缺少段落引用')
			const joined = await review(h, {
				baseRevisions: old.baseRevisions,
				changes: merge,
			})
			await h.call('crew.stop', { workId })
			await h.call('workflow.stage.apply', joined.apply)
			const current = await catalog(h)
			const calls = h.requests.length
			const { impact, apply } = await review(h, {
				baseRevisions: current.baseRevisions,
				changes: [
					{
						kind: 'split',
						workId,
						chapterId,
						before,
						newChapterId: 'temporary',
						title: '临时',
					},
					{ kind: 'merge', workId, chapterId, nextChapterId: 'temporary' },
				],
			})
			expect(impact).toMatchObject({
				diff: [],
				targets: [],
				successorMap: [],
				affectedTasks: [],
				sceneIds: [],
				assetIds: [],
			})
			expect(await h.call('workflow.stage.apply', apply)).toMatchObject({
				writes: [],
				executions: [],
				batchIds: [],
			})
			expect(await catalog(h)).toEqual(current)
			expect(await releases(h)).toEqual(saved)
			expect(h.requests).toHaveLength(calls)
		},
		() => ({ offlineTurn }),
	))

it('81：只改名、没有编剧消费旧衔接的已发布调序均不派工', () =>
	replayScenario(
		async (h, p) => {
			await plan(h, p, { paint: false })
			await start(h)
			const saved = await releases(h)
			expect(saved.map((r) => r.playable)).toEqual([true, true])
			const count = h.requests.length
			for (const edit of [
				{
					renames: [
						{ kind: 'chapter' as const, workId, id: other, title: '雨后新桥' },
					],
				},
				{
					moves: [
						{ kind: 'chapter' as const, workId, id: other, afterId: null },
					],
				},
			]) {
				const { impact, apply } = await review(h, {
					baseRevisions: (await catalog(h)).baseRevisions,
					...edit,
				})
				expect(impact).toMatchObject({
					targets: [],
					assetIds: [],
					affectedTasks: [],
				})
				expect(await h.call('workflow.stage.apply', apply)).toMatchObject({
					batchIds: [],
					executions: [],
				})
			}
			const next = await catalog(h)
			expect(next.playerChapterIds).toEqual([other, chapterId])
			expect(next.chapters[0].title).toBe('雨后新桥')
			expect(await releases(h)).toEqual(saved)
			expect(h.requests).toHaveLength(count)
		},
		() => ({ offlineTurn }),
	))

it('81：合章待办未开工又拆章，只在最终两个后继各执行一次', () =>
	replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const old = await catalog(h)
			const before = old.chapters[1].citation
			if (!before) throw new Error('缺少拆章的原段引用')
			const calls = h.requests.length
			await h.call('crew.stop', { workId })
			const req = {
				workId,
				actionKind: 'redo_chapter' as const,
				targets: [other],
				reason: '保留旧桥的出处',
			}
			const { previewRef } = await h.call('crew.rework.preview', req)
			const queued = await h.call('crew.rework.propose', {
				...req,
				previewRef,
				start: true,
			})
			if (!queued.batchId) throw new Error('未建立编剧返工')
			const joined = await review(h, {
				baseRevisions: old.baseRevisions,
				changes: merge,
			})
			const held = await h.call('workflow.stage.apply', joined.apply)
			expect(held.executions).toMatchObject([
				{ status: 'held', inputRef: { chapterId } },
			])
			expect(
				(await h.call('crew.rework.get', { workId, batchId: queued.batchId }))
					.status,
			).toBe('stopped')
			const divided = await review(h, {
				baseRevisions: (await catalog(h)).baseRevisions,
				changes: [
					{
						workId,
						chapterId,
						kind: 'split',
						before,
						newChapterId: 'bridge',
						title: '新桥',
					},
				],
			})
			const final = await h.call('workflow.stage.apply', divided.apply)
			expect(final.executions).toMatchObject([
				{ status: 'held', inputRef: { chapterId } },
				{ status: 'held', inputRef: { chapterId: 'bridge' } },
			])
			expect(
				(await h.call('crew.rework.get', { workId, batchId: held.batchIds[0] }))
					.status,
			).toBe('stopped')
			expect(await releases(h)).toEqual(saved)
			await h.call('crew.resume', { workId })
			await h.idle()
			await publishedAgain(h, p, final.batchIds[0], chapterId, 'p0001')
			await publishedAgain(h, p, final.batchIds[1], 'bridge', 'p0001')
			expect(h.requests).toHaveLength(calls + 4)
			expect(h.requests[calls]).toContain(req.reason)
		},
		() => ({ offlineTurn }),
	))

it('81：合章后新稿漏段时真实校验失败，不用旧稿重发也不撤下原发布', () =>
	replayScenario(
		async (h, p) => {
			const saved = await produce(h, p)
			const { apply } = await review(h, {
				baseRevisions: (await catalog(h)).baseRevisions,
				changes: merge,
			})
			const { batchIds } = await h.call('workflow.stage.apply', apply)
			await h.idle()
			const batch = await h.call('crew.rework.get', {
				workId,
				batchId: batchIds[0],
			})
			expect(batch.targets).toMatchObject([
				{
					targetId: chapterId,
					status: 'queued',
					outputRef: null,
					errorRef: expect.any(String),
				},
			])
			// 留着任务等人点继续，不会作废。
			expect((await h.call('crew.queue', {})).entries[0]).toMatchObject({
				state: 'needs_attention',
				canResume: true,
			})
			expect(await releases(h)).toEqual(saved)
		},
		() => ({
			offlineTurn: (n, raw) =>
				raw.includes('# 编剧（Writer）')
					? textSse('scene 旧桥\nsource p0001-p0001\n\n: 漏下第二段。 #aaaa')
					: assistant(n, raw),
		}),
	))

it('81：确实交付过演出才调导演，并把新稿上的演出一并发布，不自动绘图', () =>
	replayScenario(
		async (h, p) => {
			await upload(h, 'cg-bridge', 'navy')
			await plan(h, p, { paint: false })
			const { steps } = await h.call('workflow.get', { workId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, gate, enabled }) => ({
					stepId,
					role,
					gate,
					enabled: stepId === 'chapter_direct' || enabled,
				})),
			})
			const queue = await start(h)
			expect(queue.entries.find((e) => e.workId === workId)?.state).toBe('done')
			const { impact, apply } = await review(h, {
				baseRevisions: (await catalog(h)).baseRevisions,
				changes: merge,
			})
			for (const t of impact.targets)
				expect(t.steps).toContain('chapter_direct')
			const { batchIds, executions } = await h.call(
				'workflow.stage.apply',
				apply,
			)
			expect(executions).toMatchObject([{ inputRef: { chapterId } }])
			await h.idle()
			await publishedAgain(h, p, batchIds[0], chapterId, 'p0002')
			expect(snapshot(p.database, workId, chapterId)?.scene.script).toContain(
				'cg-bridge',
			)
			expect(
				p.database
					.prepare('SELECT count(*) AS n FROM asset_attempt WHERE work_id=?')
					.get(workId)?.n,
			).toBe(0)
		},
		() => ({
			offlineTurn: (n, raw) => {
				const last = JSON.parse(raw).messages.at(-1)
				if (last.role !== 'tool' && JSON.stringify(last).includes('art_direct'))
					return kernelSse('art_direct', {
						chapterId: JSON.stringify(last).includes(other) ? other : chapterId,
						summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
						scenes: [
							{
								sceneId,
								directives: [
									{ atLineId: 'aaaa', op: 'cg', asset: 'cg-bridge' },
								],
								aftermath: [{ lineId: 'aaaa', mode: 'end' }],
							},
						],
					})
				return offlineTurn(n, raw)
			},
		}),
	))
