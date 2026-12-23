import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { computeWorkflowStepHash } from '../../../packages/creator/src/crew/workflow/steps'
import { snapshot } from '../../../packages/creator/src/domain/publication'
import { readChapterScripts } from '../../../packages/creator/src/domain/script'
import { evaluateWorkflowPlan } from '../../../packages/creator/src/domain/settings'
import {
	bindDecision,
	makeProject,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { chapterId, ref, sceneId } from '../../fixtures/v8-k6'
import { workA as workId } from '../../fixtures/work-packages/series'
import {
	type Recording,
	recorded,
	writerReply,
} from '../../fixtures/writer-runtime'

const reviewing = (r: Recording) =>
	Boolean(r.body.tools?.some((t) => t.function.name === 'review_submit'))
const revising = (r: Recording) =>
	Boolean(r.body.tools?.some((t) => t.function.name === 'edit_scene'))
const issue = {
	category: 'fidelity',
	severity: 'major',
	sceneId,
	lineId: 'aaaa',
	description: '漏了石桥。',
	suggestion: '补上石桥。',
}
const verdict = (over: object = {}) =>
	kernelSse('review_submit', {
		chapterId,
		verdict: 'pass',
		summary: '已对照原文。',
		issues: [],
		...over,
	})

it('审稿附带的改法直接写入并发布，不再经过编剧和复审', () =>
	recorded(
		async ({ configure, start, requests, project }) => {
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			const reviews = requests.filter(reviewing)
			expect(reviews).toHaveLength(2)
			const brief = JSON.stringify(reviews[0].body.messages)
			expect(brief).toContain('本章原文')
			expect(brief).toContain('--- 场景 ' + sceneId)
			expect(requests.filter(revising)).toHaveLength(0)
			const { scenes, chapterRecord } = await readChapterScripts(project, ref)
			expect(scenes[0].source).toContain(': 石桥在雨里。 #aaaa')
			expect(chapterRecord?.published).toBe(true)
		},
		(r) => {
			if (!reviewing(r)) return writerReply(r)
			// 第一次改法指向不存在的句子，应当场退回让审稿改对。
			const corrected = r.body.messages.at(-1)?.role === 'tool'
			return verdict({
				verdict: 'revise',
				issues: [
					{
						...issue,
						lineId: corrected ? 'aaaa' : 'ffff',
						fix: { newLine: ': 石桥在雨里。' },
					},
				],
			})
		},
	))

it('没有改法的问题由编剧按句修改后复审', () => {
	let reviews = 0
	return recorded(
		async ({ configure, start, requests, project }) => {
			reviews = 0
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			const [revision] = requests.filter(revising)
			expect(JSON.stringify(revision.body.messages)).toContain('补上石桥。')
			expect(
				(await readChapterScripts(project, ref)).scenes[0].source,
			).toContain(': 雨落在石桥上。 #aaaa')
		},
		(r) => {
			if (reviewing(r))
				return verdict(
					++reviews === 1 ? { verdict: 'revise', issues: [issue] } : {},
				)
			if (!revising(r)) return writerReply(r)
			return r.body.messages.at(-1)?.role === 'tool'
				? textSse('补了石桥。')
				: kernelSse('edit_scene', {
						chapterId,
						sceneId,
						mode: 'replace_lines',
						edits: [{ lineId: 'aaaa', newLine: ': 雨落在石桥上。' }],
					})
		},
	)
})

it('设定集没有的路人开口也能发布；审过的稿子在设定变化后继续制作时不重写', () =>
	recorded(
		async ({ configure, start, requests, project }) => {
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			const published = snapshot(project.database, workId, chapterId)
			expect(published?.scene.speakerNames).toMatchObject({
				owner: '水果店老板',
				man: '路人',
			})
			const before = (await readChapterScripts(project, ref)).scenes[0].source
			const writing = () => requests.filter((r) => !reviewing(r)).length
			const drafted = writing()
			project.database
				.prepare(
					"UPDATE chapter SET publication_id=NULL,published=0,status='needs_attention' WHERE chapter_id=?",
				)
				.run(chapterId)
			await project.writeFile(
				projectFiles.character({ level: 'work', volumeId, workId }, 'guard')
					.path,
				JSON.stringify({
					formatVersion,
					entries: [
						{ id: 'guard', status: 'confirmed', name: '卫兵', aliases: [] },
					],
				}),
			)
			expect(await start()).toMatchObject({ state: 'done' })
			expect(writing()).toBe(drafted)
			expect((await readChapterScripts(project, ref)).scenes[0].source).toBe(
				before,
			)
		},
		(r) => {
			if (!reviewing(r)) return writerReply(r)
			return JSON.stringify(r.body.messages).includes('要买吗')
				? verdict()
				: verdict({
						verdict: 'revise',
						issues: [
							{
								...issue,
								fix: {
									insertAfter: ['owner as 水果店老板: 要买吗？', 'man: 不买。'],
								},
							},
						],
					})
		},
	))

it('编剧本来就要改时，写不进去的改法一并交给他，不打回整份结论', () => {
	let reviews = 0
	return recorded(
		async ({ configure, start, requests }) => {
			reviews = 0
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			expect(requests.filter(reviewing)).toHaveLength(2)
			const [revision] = requests.filter(revising)
			const text = JSON.stringify(revision.body.messages)
			expect(text).toContain('补上石桥。')
			expect(text).toContain('参考改法：: 灯还亮着。')
		},
		(r) => {
			if (reviewing(r))
				return verdict(
					++reviews === 1
						? {
								verdict: 'revise',
								issues: [
									issue,
									{
										...issue,
										lineId: undefined,
										description: '漏了灯。',
										suggestion: '补上灯。',
										fix: { newLine: ': 灯还亮着。' },
									},
								],
							}
						: {},
				)
			if (!revising(r)) return writerReply(r)
			return r.body.messages.at(-1)?.role === 'tool'
				? textSse('补好了。')
				: kernelSse('edit_scene', {
						chapterId,
						sceneId,
						mode: 'replace_lines',
						edits: [{ lineId: 'aaaa', newLine: ': 灯下，雨落在石桥上。' }],
					})
		},
	)
})

it('严重问题编剧认为不用改时，把双方理由交给创作者，不来回送审', () =>
	recorded(
		async ({ call, configure, start, requests }) => {
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'waiting_confirm' })
			expect(requests.filter(reviewing)).toHaveLength(1)
			const { items } = await call('crew.items', { workId })
			const proposal = items.find((i) => i.decisionRef)?.decisionRef
			expect(proposal).toMatchObject({ decisionKind: 'checkpoint' })
			const { sessions } = await call('session.list', {
				workId,
				role: 'reviewer',
			})
			const detail = await call('session.get', {
				workId,
				sessionId: sessions[0].sessionId,
			})
			expect(JSON.stringify(detail)).toContain('原文没有石桥。')
		},
		(r) => {
			if (reviewing(r))
				return verdict({
					verdict: 'revise',
					issues: [{ ...issue, severity: 'critical' }],
				})
			return revising(r) ? textSse('原文没有石桥。') : writerReply(r)
		},
	))

it('没有严重问题时编剧认为不用改就继续制作，不停工', () =>
	recorded(
		async ({ configure, start, requests }) => {
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			expect(requests.filter(reviewing)).toHaveLength(1)
		},
		(r) => {
			if (reviewing(r)) return verdict({ verdict: 'revise', issues: [issue] })
			return revising(r) ? textSse('原文没有石桥。') : writerReply(r)
		},
	))

it('87：审稿区分显示名、续接、字幕和停顿；场号、行号、排版及导演动作不构成返修', async () => {
	const project = await makeProject(
		join(await tempdir('review-hash-'), 'book'),
		workId,
		1,
	)
	try {
		const chapter = { workId, volumeId, chapterId: 'ch-1' }
		const options = {
			project,
			resolveModel() {
				throw new Error('比较审稿输入不应请求模型。')
			},
		}
		const plan = evaluateWorkflowPlan(project, chapter)
		const hash = (
			stepId: 'chapter_review' | 'chapter_direct' = 'chapter_review',
		) =>
			computeWorkflowStepHash(
				{ project, options },
				{
					...chapter,
					stepId,
					role: stepId === 'chapter_review' ? 'reviewer' : 'director',
					plan,
				},
			)
		const file = projectFiles.scene(chapter, '12345678')
		const original =
			'scene 归航\nsource p0001\n\nrin as 船长: 归帆。 #ac01\n@caption 码头 #ac02\n@wait 0.5 #ac03\n'
		await project.writeFile(file, original)
		const review = await hash()
		const direct = await hash('chapter_direct')
		for (const [from, to] of [
			['船长', '旅人'],
			['归帆。', '归帆。 cont'],
			['码头', '码头 wait'],
			['0.5', '1.5'],
			['归帆。', '{em}归帆。{/em}'],
			['rin as', 'aki as'],
		]) {
			await project.writeFile(file, original.replace(from, to))
			expect(
				(await readChapterScripts(project, chapter)).scenes[0].diagnostics,
			).toEqual([])
			expect(await hash(), to).not.toBe(review)
		}
		const directed = original.replace('rin as', '@bg room/dusk\nrin as')
		await project.writeFile(file, directed)
		expect(await hash()).toBe(review)
		expect(await hash('chapter_direct')).toBe(direct)
		const doc = projectFiles.chapter(chapter)
		await project.write(doc, {
			...(await project.read(doc)),
			sceneIds: ['80ca65ab'],
		})
		await expect(hash()).rejects.toMatchObject({ code: 'scene_not_found' })
		await project.writeFile(
			projectFiles.scene(chapter, '80ca65ab'),
			original
				.replace('#ac01', '#0a20')
				.replace('source p0001\n', 'source p0001-p0001\n\n'),
		)
		expect(await hash()).toBe(review)
	} finally {
		project.close()
	}
})

it('试玩时让制片改台词会换成新版验收卡；通过后再改不重复验收', () =>
	recorded(
		async ({ call, configure, start, project }) => {
			await configure({ gate: true })
			expect(await start()).toMatchObject({ state: 'waiting_confirm' })
			const open = async () =>
				(await call('crew.items', { workId })).items.find(
					(i) => i.decisionRef?.decisionKind === 'playtest',
				)?.decisionRef
			const first = await open()
			const { session } = await call('session.open', {
				workId,
				role: 'producer',
				anchorKind: 'work',
				anchorId: workId,
			})
			const { sessionId } = session
			const edit = async () => {
				await call('session.send', { workId, sessionId, text: '改这一句' })
				await expect
					.poll(
						async () =>
							(await call('session.get', { workId, sessionId })).session.status,
						{ timeout: 12000 },
					)
					.not.toBe('running')
			}
			await edit()
			await expect
				.poll(async () => (await open())?.proposalId)
				.not.toBe(first?.proposalId)
			const next = await open()
			if (!next) throw new Error('改稿后没有新的验收')
			const publicationId = snapshot(project.database, workId, chapterId)
				?.publication.publicationId
			await call(
				'session.proposal.resolve',
				bindDecision(next, { publicationId: String(publicationId) }),
			)
			await expect.poll(open).toBeUndefined()
			await edit()
			expect(await open()).toBeUndefined()
		},
		(r) => {
			if (!revising(r)) return writerReply(r)
			return r.body.messages.at(-1)?.role === 'tool'
				? textSse('改好了。')
				: kernelSse('edit_scene', {
						chapterId,
						sceneId,
						mode: 'replace_lines',
						edits: [
							{
								lineId: 'aaaa',
								newLine: `: 雨落在石桥上，第 ${r.body.messages.length} 版。`,
							},
						],
					})
		},
	))
