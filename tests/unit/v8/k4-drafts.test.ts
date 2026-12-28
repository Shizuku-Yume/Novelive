import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import type { DraftContent } from '../../../packages/creator/src/contract'
import {
	productionDemand,
	requestTask,
} from '../../../packages/creator/src/domain/execution'
import {
	crewHarness,
	type Harness,
	makeProject,
	replayScenario,
	setupGate,
} from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import {
	adoptStyledCharacter,
	artTransport,
	assistant,
	chapterId,
	pending,
	picture,
	plan,
	ref,
	scene,
	sceneId,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const base = {
	workId,
	kind: 'script' as const,
	ownerId: chapterId,
	baseRevision: 1,
}
const edit = (previous: string, next: string) => ({
	edits: [
		{
			sceneId,
			edit: {
				kind: 'text' as const,
				lineId: 'aaaa',
				previous: ': ' + previous,
				next: ': ' + next,
			},
		},
	],
})
const initial = '灯下，雨声渐远。'

function chapterUpdates(h: Harness) {
	return h.events.flatMap((e) =>
		e.type === 'chapter.changed' ? [e.payload] : [],
	)
}

async function prepareEdit(
	h: Harness,
	baseRevision: number,
	content: DraftContent,
	ownerId = chapterId,
) {
	const { draft } = await h.call('crew.draft.put', {
		...base,
		ownerId,
		baseRevision,
		content,
	})
	const key = { workId, draftId: draft.draftId }
	const { impactRef } = await h.call('editor.previewImpact', key)
	return { ...key, impactRef }
}

it('草稿按章隔离，影响清单共用，首章写入和规则只执行一次；无差异零写入', () =>
	replayScenario(async (h, p) => {
		const path = projectFiles.scene(ref, sceneId)
		const read = async () => (await p.readFile(path)).toString()
		const revision = () => p.store.getChapter(workId, chapterId)?.revision
		expect(revision()).toBe(1)
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: edit(initial, '雨停了。'),
		})
		const key = { workId, draftId: draft.draftId }
		expect(await read()).toContain(initial)
		expect(
			(await h.call('crew.draft.get', { ...base, ownerId: 'ch-2' })).draft,
		).toBeNull()
		const impact = await h.call('editor.previewImpact', key)
		expect(await h.call('workflow.stage.preview', key)).toEqual(impact)
		expect(impact.diff[0].after).toContain('雨停了。')
		expect(impact.affectedTasks).toEqual([])
		const args = { ...key, impactRef: impact.impactRef }
		await expect(
			h.call('editor.applyDraft', { ...args, choice: 'restart_new' }),
		).rejects.toThrow()
		const done = await h.call('workflow.stage.apply', args)
		expect(done.writes[0]).toMatchObject({ id: chapterId, revision: 2 })
		expect(await read()).toContain('雨停了。')
		await expect(h.call('editor.applyDraft', args)).rejects.toThrow()
		expect(p.store.listRoleRules(workId)).toHaveLength(1)
		const same = await h.call('crew.draft.put', {
			...base,
			baseRevision: 2,
			content: edit('雨停了。', '雨停了。'),
		})
		const current = { workId, draftId: same.draft.draftId }
		const clean = await h.call('editor.previewImpact', current)
		expect(clean.diff).toEqual([])
		expect(
			await h.call('editor.applyDraft', {
				...current,
				impactRef: clean.impactRef,
			}),
		).toMatchObject({ writes: [], executions: [], batchIds: [] })
		expect(revision()).toBe(2)
		expect(p.store.listRoleRules(workId)).toHaveLength(1)
		expect(chapterUpdates(h)).toEqual([])
	}))

it('确认页保留句子锚点和两段运镜，首章学习与会话不保留原始指令', () =>
	replayScenario(async (h, p) => {
		const old = (await p.readFile(projectFiles.scene(ref, sceneId))).toString()
		const rows = [
			'@zoom 1.15 target left duration 0.4',
			': 雨停了。 #aaaa',
			'@zoom 1 target stage duration 0.4',
		].join('\n')
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: {
				scenes: [
					{
						sceneId,
						sourceIds: ['p0001'],
						nvs: old.replace(`: ${initial} #aaaa`, rows),
					},
				],
			},
		})
		const key = { workId, draftId: draft.draftId }
		const { impactRef, diff } = await h.call('editor.previewImpact', key)
		expect(diff).toEqual([
			{ field: sceneId, before: `: ${initial} #aaaa`, after: rows },
		])
		await h.call('editor.applyDraft', { ...key, impactRef })
		const [rule] = (await h.call('crew.rules.list', { workId })).rules
		expect(rule.text).toContain('雨停了。')
		expect(rule.text).not.toMatch(/@zoom|#aaaa/)
		assert.isDefined(rule.firstChapterEdit)
		const { sessionId, entryId } = rule.firstChapterEdit
		const { entries } = await h.call('session.get', {
			workId,
			sessionId,
			aroundEntryId: entryId,
			limit: 1,
		})
		expect(entries[0].card?.change).toMatchObject({
			before: initial,
			after: expect.stringContaining('雨停了。'),
		})
		expect(JSON.stringify(entries[0].card?.change)).not.toMatch(/@zoom|#aaaa/)
	}))

it('G4/84：排除原第一章后，只有首个参与改编的章节会留下首章学习与真实改动引用', async () => {
	const root = await tempdir('nl-k4-first-')
	using p = await makeProject(join(root, 'book'), workId, 3)
	const h = crewHarness(root, 'strict', new Map([[workId, p]]))
	try {
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		await h.call('session.proposal.resolve', {
			...(await setupGate(p.root, workId, 'outline')),
			selection: {
				baseRevisions,
				participation: [{ workId, chapterId, participatesInAdaptation: false }],
			},
		})
		const outline = await h.call('workflow.outline.get', { workId })
		expect(outline.firstChapterId).toBe('ch-2')
		expect(outline.playerChapterIds).toEqual(['ch-2', 'ch-3'])
		const apply = async (id: string, next: string) => {
			const revision = p.store.getChapter(workId, id)?.revision
			assert.isDefined(revision)
			const args = await prepareEdit(h, revision, edit(initial, next), id)
			const receipt = await h.call('editor.applyDraft', args)
			expect(receipt.writes).toMatchObject([
				{ kind: 'chapter', id, revision: revision + 1 },
			])
			const path = projectFiles.scene({ ...ref, chapterId: id }, sceneId)
			expect((await p.readFile(path)).toString()).toContain(next)
			return receipt
		}
		const rules = async () =>
			(await h.call('crew.rules.list', { workId })).rules
		const excluded = await apply(chapterId, '序章的雨声。')
		const afterExcluded = await rules()
		const next = '石桥边，雨已经停了。'
		const learned = await apply('ch-2', next)
		const later = await apply('ch-3', '第三章天晴。')
		expect([excluded.ruleId, learned.ruleId, later.ruleId]).toStrictEqual([
			undefined,
			expect.any(String),
			undefined,
		])
		expect(afterExcluded).toEqual([])
		await h.restart()
		const saved = await rules()
		expect(saved).toMatchObject([
			{
				ruleId: learned.ruleId,
				role: 'writer',
				scopeChapterId: null,
				firstChapterEdit: {
					chapterId: 'ch-2',
					revision: learned.writes[0].revision,
				},
			},
		])
		expect(saved[0].text).toContain(initial)
		expect(saved[0].text).toContain(next)
		assert.isDefined(saved[0].firstChapterEdit)
		const { sessionId, entryId } = saved[0].firstChapterEdit
		const { session, entries } = await h.call('session.get', {
			workId,
			sessionId,
			aroundEntryId: entryId,
			limit: 1,
		})
		expect(session).toMatchObject({
			sessionId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: 'ch-2',
		})
		expect(entries).toMatchObject([
			{
				entryId,
				card: {
					change: { kind: 'text', before: initial, after: next },
				},
			},
		])
	} finally {
		await h.shutdown()
	}
})

import {
	type DomainProject,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'

it('新场、移动和行一次提交；出处不重不漏，身份不随顺序改变，边界错时原稿保留', () =>
	replayScenario(async (h, p) => {
		const file = projectFiles.chapter(ref)
		const chapter = await p.read(file)
		const ids = ['p0001', 'p0002']
		const second = 'aabb1122'
		await p.write(file, { ...chapter, paragraphIds: ids })
		await p.writeFile(
			projectFiles.scene(ref, sceneId),
			'scene 旧\nsource p0001-p0002\n\n: 天光。 #aaaa\n',
		)
		indexImportedSource(p.database, [
			{
				workId,
				volumeId,
				chapters: [
					{
						chapterId,
						title: chapter.title,
						paragraphs: ids.map((id) => ({ id, text: id })),
					},
					{
						chapterId: 'ch-2',
						title: '另章',
						paragraphs: [{ id: 'p0001', text: '另章' }],
					},
				],
			},
		])
		const field = (id: string, para: string, line: string) => ({
			sceneId: id,
			sourceIds: [para],
			nvs:
				'scene 庭院\nsource ' +
				para +
				'-' +
				para +
				'\n\n: 天光。 #' +
				line +
				'\n',
		})
		const a = field(sceneId, ids[0], 'aaaa'),
			b = field(second, ids[1], 'bbbb')
		async function put(scenes: (typeof a)[], n: number) {
			const { draft } = await h.call('crew.draft.put', {
				...base,
				baseRevision: n,
				content: { scenes },
			})
			return { workId, draftId: draft.draftId }
		}
		const bad = await put([a, { ...b, sourceIds: ['p0001'] }], 1)
		await expect(h.call('editor.previewImpact', bad)).rejects.toThrow()
		expect((await p.read(file)).sceneIds).toEqual([sceneId])
		for (const [index, scenes] of [
			[a, b],
			[field(second, ids[0], 'bbbb'), field(sceneId, ids[1], 'aaaa')],
		].entries()) {
			const key = await put(scenes, index + 1)
			const impact = await h.call('editor.previewImpact', key)
			const done = await h.call('editor.applyDraft', {
				...key,
				impactRef: impact.impactRef,
			})
			expect(done.writes[0].revision).toBe(index + 2)
			expect((await p.read(file)).sceneIds).toEqual(
				scenes.map((s) => s.sceneId),
			)
			expect(
				p.database
					.prepare(
						'SELECT scene_id,paragraph_id FROM scene_source JOIN source_location USING(anchor_id,work_id,chapter_id) WHERE chapter_id=? ORDER BY paragraph_seq',
					)
					.all(chapterId),
			).toEqual(
				scenes.map((s) => ({
					scene_id: s.sceneId,
					paragraph_id: s.sourceIds[0],
				})),
			)
		}
	}))
it('稳定行旧值跨版合并，碰同字段拒绝；过期影响清单不覆盖再编辑', () =>
	replayScenario(async (h, p) => {
		await scene(p, ': 灯下，雨声渐远。 #aaaa\n: 下一句。 #bbbb')
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: edit(initial, '薄雾。'),
		})
		const key = { workId, draftId: draft.draftId }
		const stale = await h.call('editor.previewImpact', key)
		await scene(p, ': 灯下，雨声渐远。 #aaaa\n: 独立编辑。 #bbbb')
		p.store.bumpChapterRevision(workId, chapterId)
		await expect(
			h.call('editor.applyDraft', { ...key, impactRef: stale.impactRef }),
		).rejects.toThrow()
		const next = await h.call('editor.previewImpact', key)
		await h.call('editor.applyDraft', { ...key, impactRef: next.impactRef })
		expect(
			(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
		).toContain(': 薄雾。 #aaaa\n: 独立编辑。 #bbbb')
		const clash = await h.call('crew.draft.put', {
			...base,
			content: edit(initial, '覆盖。'),
		})
		await expect(
			h.call('editor.previewImpact', { workId, draftId: clash.draft.draftId }),
		).rejects.toBeDefined()
		expect((await h.call('crew.draft.get', base)).draft).not.toBeNull()
	}))
it('设置草稿只改选定作品；视觉审阅仅采用或按列出范围重画', () =>
	replayScenario(async (h, p) => {
		const file = projectFiles.work(volumeId, workId)
		const doc = await p.read(file)
		const settings = { ...doc.settings, requirements: '严格依原文。' }
		const work = p.store.getWork(workId)
		assert(work, '设置草稿必须绑定当前作品版本')
		const { draft } = await h.call('crew.draft.put', {
			workId,
			ownerId: workId,
			kind: 'settings',
			baseRevision: work.revision,
			content: { settings },
		})
		const key = { workId, draftId: draft.draftId }
		const before = await h.call('workflow.stage.preview', key)
		expect((await p.read(file)).settings).toEqual(doc.settings)
		await h.call('workflow.stage.apply', {
			...key,
			impactRef: before.impactRef,
		})
		expect((await p.read(file)).settings).toEqual(settings)
		await adoptStyledCharacter(h, p, 'ren/neutral', 'red', 'ren')
		for (const redraw of [false, true]) {
			const assetId = 'main_visual'
			const { asset, candidate } = await registerPainterCandidate(p, {
				workId,
				volumeId,
				assetId,
				kind: 'style',
				imageData: await picture(redraw ? 'green' : 'blue'),
			})
			const review = await h.call('crew.draft.put', {
				kind: 'review',
				ownerId: assetId,
				workId,
				baseRevision: asset.revision,
				content: { visual: { assetId, candidateId: candidate.candidateId } },
			})
			const item = { workId, draftId: review.draft.draftId }
			const impact = await h.call('workflow.stage.preview', item)
			expect(impact.assetIds).toContain('ren/neutral')
			await expect(
				h.call('workflow.stage.apply', {
					...item,
					impactRef: impact.impactRef,
					redraw: true,
					targetIds: ['other'],
				}),
			).rejects.toThrow()
			const done = await h.call('workflow.stage.apply', {
				...item,
				impactRef: impact.impactRef,
				redraw,
			})
			expect(done.batchIds).toHaveLength(Number(redraw))
			expect(p.store.getAsset(workId, 'ren/neutral')?.status).toBe('stale')
			if (!redraw)
				await adoptStyledCharacter(h, p, 'ren/neutral', 'pink', 'ren')
		}
		await h.idle()
	}))

import {
	currentPublicationId,
	publishChapter,
	snapshot,
} from '../../../packages/creator/src/domain/publication'

it('K4：文字交付只广播一次正式发布；重放、无差异与迟到的旧修订不能覆盖它', () =>
	replayScenario(async (h, p) => {
		const old = await publishChapter(p, ref, 'production', 1)
		const args = await prepareEdit(h, 1, edit(initial, '雨停了。'))
		expect(chapterUpdates(h)).toEqual([])
		const applied = await h.call('editor.applyDraft', args)
		const latest = await h.call('workflow.publication', { workId, chapterId })
		expect(latest.publicationId).toBeTruthy()
		expect(latest.publicationId).not.toBe(old.publication.publicationId)
		expect(applied.publicationId).toBe(latest.publicationId)
		expect(snapshot(p.database, workId, chapterId)?.scene.script).toContain(
			'雨停了。 #aaaa',
		)
		await expect(h.call('editor.applyDraft', args)).rejects.toMatchObject({
			code: 'proposal_conflict',
		})
		const same = await prepareEdit(h, 2, edit('雨停了。', '雨停了。'))
		expect((await h.call('workflow.stage.apply', same)).writes).toEqual([])
		expect((await publishChapter(p, ref, 'production', 1)).changed).toBe(false)
		expect(currentPublicationId(p, workId, chapterId)).toBe(
			latest.publicationId,
		)
		expect(chapterUpdates(h)).toEqual([
			{
				workId,
				chapterId,
				chapterRevision: 2,
				revision: '2',
				publicationId: latest.publicationId,
				reason: 'republish',
			},
		])
	}))

it('K4：删句后冻结的剧本只含保留句；在途下游未完成不能提前切换', () =>
	replayScenario(async (h, p) => {
		await scene(p, ': 门响了。 #aaaa\n: 桥上有人。 #bbbb\n: 灯亮了。 #cccc')
		const old = await publishChapter(p, ref, 'production', 1)
		const remove = (lineId: string) => ({
			edits: [{ sceneId, edit: { kind: 'delete' as const, lineId } }],
		})
		const first = await h.call(
			'workflow.stage.apply',
			await prepareEdit(h, 1, remove('bbbb')),
		)
		expect(first.publicationId).not.toBe(old.publication.publicationId)
		const kept = snapshot(p.database, workId, chapterId)
		assert(kept, '删除中间句后应有可重读的发布')
		expect(kept.publication.publicationId).toBe(first.publicationId)
		expect(kept.scene.script).toContain('灯亮了。 #cccc')
		expect(kept.scene.script).not.toContain('#bbbb')
		requestTask(p, productionDemand(workId, chapterId))
		const next = await h.call(
			'editor.applyDraft',
			await prepareEdit(h, 2, remove('aaaa')),
		)
		expect(next.writes[0].revision).toBe(3)
		expect(next.publicationId).toBeNull()
		expect(snapshot(p.database, workId, chapterId)).toEqual(kept)
		expect(chapterUpdates(h).map((e) => e.publicationId)).toEqual([
			first.publicationId,
		])
	}))

for (const choice of ['finish_old', 'restart_new'] as const)
	it(
		'在途 ' + choice + '：两次应用冻结原章，不清可玩发布；只重启所列图',
		() => {
			let release = Promise.withResolvers<void>(),
				entered = Promise.withResolvers<void>()
			let block = false
			return replayScenario(
				async (h, p) => {
					block = true
					release = Promise.withResolvers<void>()
					entered = Promise.withResolvers<void>()
					expect((await publishChapter(p, ref, 'production', 1)).changed).toBe(
						true,
					)
					const old = currentPublicationId(p, workId, chapterId)
					pending(p, 'cg-bridge')
					pending(p, 'cg-lake', 'ch-2')
					const args = {
						workId,
						actionKind: 'batch_redraw' as const,
						targets: ['cg-bridge', 'cg-lake'],
						reason: '雨后',
					}
					const preview = await h.call('crew.rework.preview', args)
					const start = await h.call('crew.rework.propose', {
						...args,
						previewRef: preview.previewRef,
						start: true,
					})
					assert(start.batchId, '立即执行应创建重画批次')
					const batch = { workId, batchId: start.batchId }
					await entered.promise
					let initialId = '',
						newBatch = ''
					try {
						const first = await h.call('crew.rework.get', batch)
						const active = first.targets.find((t) => t.status === 'running')
						assert(active?.executionId, '冻结输入必须属于运行中的执行')
						expect(active.targetId).toBe('cg-bridge')
						initialId = active.executionId
						const input = active.inputRef
						expect(input.inputChapterRevision).toBe(1)
						expect(input.styleSnapshotRef?.contentId).toBeTruthy()
						assert(input.chapterSnapshotRef, '重画执行应冻结原章文本')
						expect(
							(await p.readFile(input.chapterSnapshotRef.path)).toString(),
						).toContain(initial)
						for (const n of choice === 'finish_old' ? [1, 2] : [1]) {
							const draft = await h.call('crew.draft.put', {
								...base,
								baseRevision: n,
								content: edit(
									n === 1 ? initial : '灯火。',
									n === 1 ? '灯火。' : '薄雾。',
								),
							})
							const key = { workId, draftId: draft.draft.draftId }
							const impact = await h.call('editor.previewImpact', key)
							expect(impact.affectedTasks.map((t) => t.executionId)).toEqual([
								initialId,
							])
							expect(impact.affectedTasks[0].inputRef).toEqual(input)
							await expect(
								h.call('editor.applyDraft', {
									...key,
									impactRef: impact.impactRef,
								}),
							).rejects.toThrow()
							const applied = await h.call('editor.applyDraft', {
								...key,
								impactRef: impact.impactRef,
								choice,
							})
							expect(applied.publicationId).toBeTruthy()
							expect(applied.publicationId).not.toBe(old)
							expect(applied.decision).toBe(choice)
							if (choice === 'restart_new') {
								expect(applied.executions).toHaveLength(1)
								expect(applied.executions[0].executionId).not.toBe(initialId)
								expect(
									applied.executions[0].inputRef.inputChapterRevision,
								).toBe(2)
								newBatch = applied.batchIds[0]
							} else expect(applied.executions).toEqual([])
						}
					} finally {
						block = false
						release.resolve()
					}
					const publication = currentPublicationId(p, workId, chapterId)
					await h.idle()
					const done = await h.call('crew.rework.get', batch)
					expect(
						done.targets.find((t) => t.targetId === 'cg-lake')?.status,
						JSON.stringify(done),
					).toBe('success')
					expect(currentPublicationId(p, workId, chapterId)).toBe(publication)
					const target = done.targets.find((t) => t.targetId === 'cg-bridge')
					assert(target, '结算后仍应保留石桥任务')
					expect(target.status, JSON.stringify(target)).toBe(
						choice === 'finish_old' ? 'success' : 'stopped',
					)
					if (choice === 'restart_new') {
						const restarted = await h.call('crew.rework.get', {
							workId,
							batchId: newBatch,
						})
						expect(restarted.status).toBe('success')
						expect(restarted.targets[0].inputRef.inputChapterRevision).toBe(2)
					} else {
						const input = p.database
							.prepare(
								"SELECT input_ref FROM asset_attempt WHERE execution_id=? AND status='candidate'",
							)
							.get(initialId)
						assert(
							typeof input?.input_ref === 'string',
							'旧执行应留下候选图的输入记录',
						)
						expect(JSON.parse(input.input_ref)).toMatchObject({
							inputChapterRevision: 1,
							chapterSnapshotRef: target.inputRef.chapterSnapshotRef,
						})
						expect(
							(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
						).toContain('薄雾。')
					}
				},
				(p, _, mode) => ({
					beforeModel: async (_, role) => {
						if (block && role === 'painter') {
							entered.resolve()
							await release.promise
						}
					},
					offlineTurn: assistant,
					imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
				}),
			)
		},
	)
async function portraits(h: Harness, p: DomainProject) {
	const id = 'rin/coat/neutral',
		face = 'rin/coat/smile'
	const portrait = await adoptStyledCharacter(h, p, id, 'navy', 'rin')
	const styleRef = p.store.getAsset(workId, 'main_visual')?.currentContent
	assert(styleRef, '表情派生应绑定已采用的画风')
	const candidate = await registerPainterCandidate(p, {
		workId,
		volumeId,
		kind: 'expression',
		assetId: face,
		baseAssetId: id,
		baseRef: portrait.currentContent,
		styleRef,
		imageData: await picture('blue'),
	})
	await h.call('bibleAssets.adoptCandidate', {
		workId,
		assetId: face,
		candidateId: candidate.candidate.candidateId,
		targetRevision: candidate.asset.revision,
	})
	return { id, face }
}

it('K4：只换中间一句的继承表情，下一句复原；在途的共用图不能提前发布', () =>
	replayScenario(async (h, p) => {
		const { id, face } = await portraits(h, p)
		await scene(
			p,
			`@show ${id} left\n: 雨停了。 #aaaa\n: 门响了。 #bbbb\n: 有人来了。 #cccc`,
		)
		const prior = await publishChapter(p, ref, 'production', 1)
		const swap = (previous: string, next: string) => ({
			edits: [
				{
					sceneId,
					edit: { kind: 'expression' as const, lineId: 'bbbb', previous, next },
				},
			],
		})
		const first = await h.call(
			'editor.applyDraft',
			await prepareEdit(h, 1, swap(id, face)),
		)
		const frozen = snapshot(p.database, workId, chapterId)
		assert(frozen, '切换表情后应能重读发布脚本')
		expect(frozen.publication.publicationId).toBe(first.publicationId)
		expect(first.publicationId).not.toBe(prior.publication.publicationId)
		expect(frozen.scene.script).toContain(
			`@show ${face} left\n: 门响了。 #bbbb\n@show ${id} left\n: 有人来了。 #cccc`,
		)
		requestTask(p, {
			...productionDemand(workId),
			kind: 'asset',
			targetId: id,
			inputRef: { chapterId: 'ch-2', assetId: id, upstreamResultRefs: [] },
		})
		const pending = await h.call(
			'editor.applyDraft',
			await prepareEdit(h, 2, swap(face, id)),
		)
		expect(pending.writes[0].revision).toBe(3)
		expect(pending.publicationId).toBeNull()
		expect(snapshot(p.database, workId, chapterId)).toEqual(frozen)
		expect(chapterUpdates(h).map((e) => e.publicationId)).toEqual([
			first.publicationId,
		])
	}))

it('演出动作、独立表情与台词按原段逐行提交', () =>
	replayScenario(async (h, p) => {
		const { id, face } = await portraits(h, p)
		await scene(p, '@show ' + id + ' left\n: 灯下，雨声渐远。 #aaaa')
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: {
				edits: [
					{
						sceneId,
						edit: {
							kind: 'expression',
							lineId: 'aaaa',
							previous: id,
							next: face,
						},
					},
				],
			},
		})
		await scene(p, '@show ' + id + ' left\n: 只改了这句。 #aaaa')
		p.store.bumpChapterRevision(workId, chapterId)
		const prior = await publishChapter(p, ref, 'production', 2)
		expect(prior.changed).toBe(true)
		const key = { workId, draftId: draft.draftId }
		const impact = await h.call('editor.previewImpact', key)
		const applied = await h.call('editor.applyDraft', {
			...key,
			impactRef: impact.impactRef,
		})
		expect(applied.publicationId).not.toBe(prior.publication.publicationId)
		const published = snapshot(p.database, workId, chapterId)
		assert(published, '编辑表情后应保留可玩发布')
		expect(published.assets.map((a) => a.id)).toEqual([face])
		expect(published.publication.publicationId).toBe(applied.publicationId)
		const output = (
			await p.readFile(projectFiles.scene(ref, sceneId))
		).toString()
		expect(output).toContain('@show ' + face + ' left')
		expect(output).toContain(': 只改了这句。 #aaaa')
		expect(
			p.database
				.prepare('SELECT asset_id FROM chapter_asset_ref WHERE scene_id=?')
				.get(sceneId)?.asset_id,
		).toBe(face)

		// The alternate portrait remains registered but its formal bytes are gone.
		const alternate = p.store.getAsset(workId, id)
		assert(alternate?.currentContent, '移除正式文件前替代立绘必须已采用')
		await p.removeFile(alternate.filePath)
		const missing = await prepareEdit(h, 3, {
			edits: [
				{
					sceneId,
					edit: {
						kind: 'expression',
						lineId: 'aaaa',
						previous: face,
						next: id,
					},
				},
			],
		})
		const held = await h.call('editor.applyDraft', missing)
		expect(held.writes[0].revision).toBe(4)
		expect(held.publicationId).toBeNull()
		expect(
			(await h.call('workflow.publication', { workId, chapterId })).missingRefs,
		).toEqual([id])
		expect(snapshot(p.database, workId, chapterId)).toEqual(published)
		expect(chapterUpdates(h).map((e) => e.publicationId)).toEqual([
			applied.publicationId,
		])
	}))

it('回看目录用真实后继章替换原目标；只有应用才移动出处', () =>
	replayScenario(async (h, p) => {
		const { baseRevisions } = await h.call('workflow.outline.get', { workId })
		const { draft } = await h.call('crew.draft.put', {
			workId,
			kind: 'review',
			ownerId: 'outline',
			baseRevision: 1,
			content: {
				outline: {
					baseRevisions,
					changes: [
						{ workId, chapterId, kind: 'merge', nextChapterId: 'ch-2' },
					],
				},
			},
		})
		const key = { workId, draftId: draft.draftId }
		const impact = await h.call('workflow.stage.preview', key)
		expect(impact.successorMap).toContainEqual({
			originalId: 'ch-2',
			successorId: chapterId,
		})
		expect(
			impact.targets.some(
				(t) => t.originalId === 'ch-2' && t.actualId === chapterId,
			),
		).toBe(true)
		expect(p.store.getChapter(workId, 'ch-2')).toBeDefined()
		const result = await h.call('workflow.stage.apply', {
			...key,
			impactRef: impact.impactRef,
		})
		expect(result.writes).toContainEqual({
			kind: 'outline',
			id: workId,
			revision: 2,
		})
		expect(
			p.database
				.prepare(
					'SELECT count(*) n FROM source_location WHERE work_id=? AND chapter_id=?',
				)
				.get(workId, chapterId)?.n,
		).toBe(2)
	}))

it('K4 只采用勾选的场次改写，动作、独白、别名与标记保留作品出处；旧执行不得重置发布', () =>
	replayScenario(async (h, p) => {
		await p.write(
			projectFiles.character({ level: 'work', workId, volumeId }, 'rin'),
			{
				formatVersion,
				entries: [
					{
						id: 'rin',
						name: '凛',
						aliases: [],
						status: 'confirmed',
						firstSeenChapter: chapterId,
					},
				],
			},
		)
		const nvs =
			'scene 庭院\nsource p0001-p0001\n\nrin (inner): {em}灯火{/em}。 #aaaa\nrin as 旅人: {speed 1.2}{ruby yǔ}雨{/ruby}{/speed}{wait 0.5} #bbbb\n@wait 0.2 #cccc\n'
		const rows = [{ sceneId, sourceIds: ['p0001'], nvs }]
		expect((await publishChapter(p, ref, 'production', 1)).changed).toBe(true)
		const pub = currentPublicationId(p, workId, chapterId)
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: { scenes: rows },
		})
		const key = { workId, draftId: draft.draftId }
		await h.restart()
		const preview = await h.call('editor.previewImpact', key)
		const done = await h.call('editor.applyDraft', {
			...key,
			impactRef: preview.impactRef,
		})
		// 画面齐全的改写直接上线，不用再走一遍制作。
		expect(done.publicationId).not.toBe(pub)
		expect(currentPublicationId(p, workId, chapterId)).toBe(done.publicationId)
		expect(
			(await p.readFile(projectFiles.scene(ref, sceneId))).toString(),
		).toEqual(nvs)
		expect(
			p.database
				.prepare('SELECT count(*) n FROM scene_source WHERE chapter_id=?')
				.get(chapterId)?.n,
		).toBe(1)
		expect((await h.call('crew.draft.get', base)).draft).toBeNull()
	}))

it('选场改写逐差异采用：挂起后按事项恢复，错误原段或未勾选行均不误写', () =>
	replayScenario(async (h, p) => {
		const id = randomUUID()
		const path = 'source/production/rewrites/' + id + '.json'
		const nvs = 'scene 庭院\nsource p0001-p0001\n\n: 风。 #aaaa\n: 雨。 #bbbb\n'
		const source = projectFiles.scene(ref, sceneId)
		await p.writeFile(source, nvs)
		await p.writeFile(
			path,
			JSON.stringify({
				nvs,
				proposal: {
					workId,
					chapterId,
					sceneId,
					proposalId: id,
					expectedRevision: 'v1',
					hunks: [
						{
							id: 'h1',
							afterLineId: null,
							before: [': 风。 #aaaa'],
							after: [': 轻风。 #aaaa'],
						},
						{
							id: 'h2',
							afterLineId: 'aaaa',
							before: [': 雨。 #bbbb'],
							after: [': 大雨。 #bbbb'],
						},
					],
				},
			}),
		)
		p.database
			.prepare(
				"INSERT INTO pending_action(pending_id,work_id,kind,chapter_id,scene_id,payload,created_at) VALUES(?,?,'rewrite',?,?,?,?)",
			)
			.run(
				'pending',
				workId,
				chapterId,
				sceneId,
				JSON.stringify({ proposalId: id }),
				Date.now(),
			)
		const rewrite = {
			itemId: 'pending',
			sceneId,
			hunkIds: ['h1'],
			sourceIds: ['p0001'],
		}
		const bad = await h.call('crew.draft.put', {
			...base,
			content: { rewrite: { ...rewrite, sourceIds: ['p0002'] } },
		})
		await expect(
			h.call('editor.previewImpact', { workId, draftId: bad.draft.draftId }),
		).rejects.toThrow()
		const { draft } = await h.call('crew.draft.put', {
			...base,
			content: { rewrite },
		})
		const key = { workId, draftId: draft.draftId }
		await h.restart()
		const info = await h.call('editor.previewImpact', key)
		expect(info.diff).toHaveLength(1)
		await h.call('editor.applyDraft', { ...key, impactRef: info.impactRef })
		expect((await p.readFile(source)).toString()).toBe(
			nvs.replace('风。', '轻风。'),
		)
		expect(await p.exists(path)).toBe(false)
		expect(
			p.database
				.prepare('SELECT status FROM crew_item WHERE work_id=? AND item_id=?')
				.get(workId, 'pending')?.status,
		).toBe('resolved')
	}))

it('S36：导演起步后两次应用，后继画师仍用同一原章和画风；旧链不覆盖正式稿', () => {
	let waiting = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>()
	return replayScenario(
		async (h, p) => {
			waiting = Promise.withResolvers<void>()
			resume = Promise.withResolvers<void>()
			await plan(h, p)
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
					{
						stepId: 'first_chapter_visual',
						role: 'painter',
						enabled: true,
						gate: 'auto',
					},
					{
						stepId: 'chapter_write',
						role: 'writer',
						enabled: false,
						gate: 'auto',
					},
					{
						stepId: 'chapter_review',
						role: 'reviewer',
						enabled: false,
						gate: 'auto',
					},
					{
						stepId: 'chapter_direct',
						role: 'director',
						enabled: true,
						gate: 'auto',
					},
					{
						stepId: 'chapter_paint',
						role: 'painter',
						enabled: true,
						gate: 'auto',
						maxRetries: 0,
					},
					{
						stepId: 'chapter_inspect',
						role: 'art_supervisor',
						enabled: false,
						gate: 'auto',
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
			await Promise.race([
				waiting.promise,
				h.idle().then((q) => {
					throw new Error(
						'未进入导演阶段。' +
							JSON.stringify(q) +
							JSON.stringify(
								p.database
									.prepare('select step_id,status from workflow_step_state')
									.all(),
							),
					)
				}),
			])
			let snapshot = ''
			try {
				for (const n of [1, 2]) {
					const { draft } = await h.call('crew.draft.put', {
						...base,
						baseRevision: n,
						content: edit(
							n === 1 ? initial : '雨停。',
							n === 1 ? '雨停。' : '雨很轻。',
						),
					})
					const key = { workId, draftId: draft.draftId }
					const impact = await h.call('editor.previewImpact', key)
					expect(impact.affectedTasks).toHaveLength(1)
					const input = impact.affectedTasks[0].inputRef
					expect(input.inputChapterRevision).toBe(1)
					assert(
						input.chapterSnapshotRef?.contentId,
						'在途任务必须引用冻结的章节快照',
					)
					if (n === 1) snapshot = input.chapterSnapshotRef.contentId
					expect(input.chapterSnapshotRef.contentId).toBe(snapshot)
					await h.call('editor.applyDraft', {
						...key,
						impactRef: impact.impactRef,
						choice: 'finish_old',
					})
				}
			} finally {
				resume.resolve()
			}
			await h.idle()
			const original = p.database
				.prepare(
					"SELECT input_ref, candidate_id FROM asset_attempt WHERE asset_id='cg-stage' ORDER BY rowid LIMIT 1",
				)
				.get()
			expect(
				original?.candidate_id,
				JSON.stringify(
					p.store.listSessions(workId).map((s) => [s.role, s.status]),
				),
			).toBeTruthy()
			const stored = JSON.parse(String(original?.input_ref))
			expect(stored.chapterSnapshotRef.contentId).toBe(snapshot)
			expect(stored.inputChapterRevision).toBe(1)
			expect(stored.styleSnapshotRef?.path).toBeTruthy()
			const official = (
				await p.readFile(projectFiles.scene(ref, sceneId))
			).toString()
			expect(official).toContain('雨很轻。')
			expect(official).not.toContain('cg-stage')
			expect(p.store.getChapter(workId, chapterId)?.revision).toBe(3)
		},
		(p, _, mode) => ({
			beforeModel: async (_, role) => {
				if (role === 'director') {
					waiting.resolve()
					await resume.promise
				}
			},
			offlineTurn: (n, raw) => {
				const last = JSON.parse(raw).messages.at(-1)
				if (
					last.role !== 'tool' &&
					JSON.stringify(last).includes('art_direct') &&
					JSON.stringify(last).includes(chapterId)
				)
					return kernelSse('art_direct', {
						chapterId,
						summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
						scenes: [
							{
								sceneId,
								directives: [{ atLineId: 'aaaa', op: 'cg', asset: 'cg-stage' }],
								aftermath: [{ lineId: 'aaaa', mode: 'end' }],
								newAssets: [
									{ id: 'cg-stage', kind: 'cg', name: '雨', description: '雨' },
								],
							},
						],
					})
				return assistant(n, raw)
			},
			imageEngine: artTransport(p, mode, () => 'draw').imageEngine,
		}),
	)
})
