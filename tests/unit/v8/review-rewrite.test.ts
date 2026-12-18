import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import {
	computeWorkflowStepHash,
	extractLatestReviewVerdict,
} from '../../../packages/creator/src/crew/workflow/steps'
import { readChapterScripts } from '../../../packages/creator/src/domain/script'
import {
	evaluateWorkflowPlan,
	writePreferences,
} from '../../../packages/creator/src/domain/settings'
import { indexImportedSource } from '../../../packages/creator/src/domain/source'
import {
	bindDecision,
	crewHarness,
	makeProject,
	noChapterModel,
	prepareVisualResult,
	volumeId,
} from '../../fixtures/crew-decisions'
import {
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
	textSse,
} from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { workA as workId } from '../../fixtures/work-packages/series'
import type { RequestBody } from '../../fixtures/writer-runtime'

const chapterId = 'ch-3'
const ref = { workId, volumeId, chapterId }
const initial =
	'scene 潮声\nsource p0001-p0002\n\n: 风穿过旧灯塔。 #ac01\n\nscene 归航\nsource p0003-p0027\n\n: 末班船入港。 #ac02'
const shifted = initial
	.replace('p0001-p0002', 'p0001-p0003')
	.replace('p0003-p0027', 'p0004-p0027')
const equivalent = initial
	.replace('#ac01', '#bb01')
	.replace('#ac02', '#bb02')
	.replace('\n\n:', '\n\n\n:')
const fix1 = '把第三段归入首场，次场从第四段开始。'
const fix2 = '将首场改名为潮声初起，保留台词。'

const renamed = shifted.replace('scene 潮声', 'scene 潮声初起')
type Scenario = {
	name: string
	revisions: string[]
	fixes: string[]
	changed: boolean
	repairs: number
	submitFirst?: boolean
	separate?: boolean
	lastSubmitOnly?: boolean
}
const cases: Scenario[] = [
	{
		name: '仅改场名，须重新审稿后才发布',
		revisions: [initial.replace('scene 潮声', 'scene 潮声初起')],
		fixes: [fix2],
		changed: true,
		repairs: 0,
	},
	...[false, true].flatMap((submitFirst) =>
		[false, true].map((separate) => ({
			name:
				(submitFirst ? '先提交' : '先退回') +
				(separate ? '分包' : '同包') +
				'，连续改出处、场名并校正后复审',
			revisions: [shifted, renamed],
			fixes: [fix1, fix2],
			changed: true,
			repairs: submitFirst && separate ? 2 : 1,
			submitFirst,
			separate,
		})),
	),
	{
		name: '等价重交只改行号和排版，仍停机且不再请求审稿',
		revisions: [equivalent],
		fixes: [fix1],
		changed: false,
		repairs: 1,
	},
	{
		name: '二审仅提交，校正后原稿重交不发第三轮、复用不串首审退回单',
		revisions: [shifted, shifted],
		fixes: [fix1, fix2],
		changed: false,
		repairs: 1,
		lastSubmitOnly: true,
	},
]

const firstLocation = {
	sceneId: '12345678',
	lineId: 'ac01',
	sourceParagraphId: 'p0003',
}
const secondLocation = {
	sceneId: '87654321',
	lineId: 'ac02',
	sourceParagraphId: 'p0008',
}
const reviewSummary = (round: number) => `第 ${round} 轮审稿总评`
const returnSummary = (round: number) => `第 ${round} 轮退回缘由`
const extraFix = (round: number) => `第 ${round} 轮保留次场的入港时刻`
const returnFix = (round: number) => `第 ${round} 轮保留首场的风向`
const incomplete = (candidate: string, remaining: number) =>
	candidate
		.replace('p0027', 'p00' + (27 - remaining))
		.replace(
			'#ac02',
			remaining === 2
				? `${'海浪仍在拍打旧码头。'.repeat(1000)} #ac02`
				: '#ac02',
		)

function reviewReplies(s: Scenario, index: number) {
	const round = index + 1
	const guidance = s.fixes[index]
	const replies = [
		() =>
			kernelSseTurn('对照原文与现稿。', [
				{ name: 'source_read', args: { chapterId, limit: 27 } },
				{ name: 'script_read_chapter', args: { chapterId } },
			]),
	]
	if (!guidance) {
		replies.push(() =>
			kernelSse('review_submit', {
				chapterId,
				verdict: 'pass',
				summary: '已按要求修正。',
				issues: [],
			}),
		)
	} else {
		const submit = {
			name: 'review_submit',
			args: {
				chapterId,
				verdict: 'revise',
				summary: reviewSummary(round),
				issues: [
					{
						...firstLocation,
						category: 'fidelity',
						severity: 'major',
						description: '开场有误',
						suggestion: guidance,
					},
					{
						...secondLocation,
						category: 'continuity',
						severity: 'minor',
						description: '核对次场',
						suggestion: extraFix(round),
					},
				],
			},
		}
		const sendBack = {
			name: 'review_return_to_writer',
			args: {
				chapterId,
				summary: returnSummary(round),
				requiredFixes: [
					{ ...firstLocation, issue: '开场有误', guidance },
					{
						...firstLocation,
						sourceParagraphId: 'p0002',
						issue: '核对首场风向',
						guidance: returnFix(round),
					},
				],
			},
		}
		if (s.lastSubmitOnly && round === s.fixes.length)
			replies.push(() => kernelSse(submit.name, submit.args))
		else {
			const tools = s.submitFirst ? [submit, sendBack] : [sendBack, submit]
			if (s.separate)
				replies.push(
					...tools.map(
						({ name, args }) =>
							() =>
								kernelSse(name, args),
					),
				)
			else replies.push(() => kernelSseTurn('退回修改。', tools))
		}
	}
	replies.push(() => textSse('已提交本轮审稿。'))
	return replies
}

function offline(s: Scenario) {
	let notes = 0
	let writes = 0
	let reviews = 0
	const drafts = [
		initial,
		...s.revisions.flatMap((draft) => [
			...Array.from({ length: s.repairs }, (_, i) =>
				incomplete(draft, s.repairs - i),
			),
			draft,
		]),
	]
	const replies = [...s.fixes, undefined].flatMap((_, i) => reviewReplies(s, i))
	return (_n: number, raw: string) => {
		const { messages, tools } = JSON.parse(raw) as RequestBody
		const system = JSON.stringify(messages[0])
		if (system.includes('Writer notes')) {
			if (++notes === 1) return kernelSse('script_read_chapter', { chapterId })
			return textSse('笔记 p0003：潮涨时风穿过灯塔。')
		}
		if (tools?.some((t) => t.function.name === 'review_submit')) {
			const reply = replies[reviews++]
			if (!reply) throw new Error('多发了审稿请求')
			return reply()
		}
		if (system.includes('Writer）')) {
			const draft = drafts[writes++]
			if (!draft) throw new Error('多发了编剧请求')
			return textSse(draft)
		}
		if (system.includes('Archivist')) return textSse('目录已核对。')
		throw new Error('收到意外的离线请求')
	}
}

async function book(root: string) {
	const p = await makeProject(root, workId, 3)
	const doc = projectFiles.chapter(ref)
	const paragraphs = Array.from({ length: 27 }, (_, i) => ({
		id: `p${String(i + 1).padStart(4, '0')}`,
		text: `海岸日记第${i + 1}段。`,
	}))
	await p.write(doc, {
		...(await p.read(doc)),
		paragraphIds: paragraphs.map(({ id }) => id),
		sceneIds: ['12345678', '87654321'],
	})
	await p.writeFile(
		projectFiles.scene(ref, '12345678'),
		'scene 准备时旧稿\nsource p0001-p0002\n\n: 旧潮。 #dc01\n',
	)
	await p.writeFile(
		projectFiles.scene(ref, '87654321'),
		'scene 老码头\nsource p0003-p0027\n\n: 旧船。 #dc02\n',
	)
	indexImportedSource(p.database, [
		{
			workId,
			volumeId,
			chapters: p.store
				.listChapters(workId)
				.map(({ chapterId: id, title }) => ({
					chapterId: id,
					title,
					paragraphs:
						id === chapterId
							? paragraphs
							: [{ id: 'p0001', text: '前置说明。' }],
				})),
		},
	])
	// 模型历史里没有落盘时的替换结果；另有一次旧的 script_read_chapter 工具读数。
	writePreferences(p, workId, {
		writerOverride: {
			style: '',
			constraints: '',
			replacements: [{ find: '旧灯塔', replace: '白灯塔' }],
		},
	})
	await prepareVisualResult({ project: p, workId, volumeId })
	return p
}

function latest(req: RequestBody) {
	return kernelRequestText({ messages: req.messages.slice(-1) })
}

it.each(cases)(
	'88：首个参与改编的是第三章（27段），$name',
	async (scenario) => {
		const { changed, revisions, fixes, repairs } = scenario
		const root = await tempdir('rewrite-')
		for (const mode of ['record', 'strict'] as const) {
			const p = await book(join(root, mode))
			const h = crewHarness(root, mode, new Map([[workId, p]]), {
				offlineTurn: offline(scenario),
			})
			try {
				await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
				await h.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						...noChapterModel.map((s) => ({
							...s,
							...(s.stepId === 'chapter_review' ? { maxReviewRounds: 5 } : {}),
							enabled:
								s.stepId === 'chapter_write' || s.stepId === 'chapter_review',
						})),
						{
							stepId: 'outline',
							role: 'archivist',
							enabled: true,
							gate: 'manual',
						},
						{
							stepId: 'first_chapter_visual',
							role: 'painter',
							enabled: true,
							gate: 'auto',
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
				await h.idle()
				const { decisionRef } = await h.item(workId)
				expect(decisionRef.decisionKind).toBe('outline')
				const layout = await h.call('workflow.outline.get', { workId })
				await h.call(
					'session.proposal.resolve',
					bindDecision(decisionRef, {
						baseRevisions: layout.baseRevisions,
						participation: layout.chapters.slice(0, 2).map((c) => ({
							workId,
							chapterId: c.chapterId,
							participatesInAdaptation: false,
						})),
					}),
				)
				await h.idle()
				expect(
					(await h.call('workflow.outline.get', { workId })).playerChapterIds,
				).toEqual([chapterId])
				const queue = await h.call('crew.queue', {})
				const requests = h.requests.map((raw) => JSON.parse(raw) as RequestBody)

				const saved = await readChapterScripts(p, ref)

				expect(queue.entries[0], queue.entries[0].reason).toMatchObject(
					changed
						? { state: 'done' }
						: {
								state: 'needs_attention',
								reason: '本章审稿重复要求返修，但剧本没有变化。',
							},
				)
				const reviewers = requests.filter((r) =>
					r.tools?.some((t) => t.function.name === 'review_submit'),
				)
				const reviewed = [
					initial,
					...(changed ? revisions : revisions.slice(0, -1)),
				]
				let offset = 0
				for (const [i, current] of reviewed.entries()) {
					const round = i + 1
					const length = reviewReplies(scenario, i).length
					expect(latest(reviewers[offset])).toContain(
						'ch-3，第 ' + round + ' 轮审校',
					)
					for (const scene of current.split('\n\nscene '))
						expect(latest(reviewers[offset + 1])).toContain(
							scene.replace('旧灯塔', '白灯塔'),
						)
					const verdictText = kernelRequestText({
						messages: reviewers
							.slice(offset + 2, offset + length)
							.flatMap((r) =>
								r.messages.slice(-2).filter((m) => m.role === 'tool'),
							),
					})
					expect(verdictText).toContain(i < fixes.length ? '需修改' : '通过')
					if (fixes[i]) {
						expect(verdictText).toContain(fixes[i])
						expect(verdictText).toContain(extraFix(round))
						if (!(scenario.lastSubmitOnly && round === fixes.length))
							expect(verdictText).toContain('修改要求：' + fixes[i])
					}
					offset += length
				}
				expect(reviewers).toHaveLength(offset)
				if (scenario.lastSubmitOnly) {
					const session = p.store.findSessionByAnchor(
						workId,
						'reviewer',
						'chapter',
						chapterId,
					)
					assert(session, '缺少审稿会话')
					expect(session.status).toBe('done')
					expect(session.inputHash).not.toBeNull()
					const reused = extractLatestReviewVerdict(
						p,
						session.sessionId,
						chapterId,
						0,
					)
					expect(reused?.returnSummary).toBeUndefined()
					expect(reused).toMatchObject({
						verdict: 'revise',
						summary: reviewSummary(2),
						requiredFixes: [
							{ ...firstLocation, guidance: fix2 },
							{ ...secondLocation, guidance: extraFix(2) },
						],
					})
				}
				expect(saved.chapterRecord?.published).toBe(changed)
				expect(saved.scenes[0].parsed[0].title).toBe(
					changed ? '潮声初起' : '潮声',
				)
				expect(saved.scenes[0].parsed[0].source.to).toBe(
					revisions.length === 2 ? 'p0003' : 'p0002',
				)
				expect(saved.scenes.map((s) => s.source.trimEnd()).join('\n\n')).toBe(
					revisions.at(-1)?.replace('旧灯塔', '白灯塔'),
				)
				const writers = requests.filter((r) =>
					JSON.stringify(r.messages[0]).includes('Writer）'),
				)
				expect(writers).toHaveLength(1 + fixes.length * (1 + repairs))
				const prep = requests.filter((r) =>
					JSON.stringify(r.messages[0]).includes('Writer notes'),
				)
				expect(prep).toHaveLength(2 + fixes.length)
				expect(latest(prep[1])).toContain('准备时旧稿')
				expect(latest(writers[0])).not.toContain('准备时旧稿')
				expect(kernelRequestText(writers[0])).not.toContain(
					'本轮返修的完整现稿',
				)
				expect(latest(writers[0])).toContain('编写完整 .nvs 剧本初稿')
				expect(kernelRequestText(writers[0])).not.toContain('writer:standard')
				const writerSession = p.store.findSessionByAnchor(
					workId,
					'writer',
					'chapter',
					chapterId,
				)
				assert(writerSession)
				const { entries } = await h.call('session.get', {
					workId,
					sessionId: writerSession.sessionId,
					limit: 200,
				})
				const drafts = entries.filter(
					(entry) => entry.scriptDraft !== undefined,
				)
				for (const [i, fix] of fixes.entries()) {
					const round = i + 1
					const first = 1 + i * (1 + repairs)
					const writer = writers[first]
					const hasReturn = !(scenario.lastSubmitOnly && round === fixes.length)
					const now = reviewed[i]
					for (let j = 0; j < repairs; j++) {
						const correction = writers[first + 1 + j]
						const messages = correction.messages.slice(-4 - j * 2)
						const texts = messages.map((message) =>
							kernelRequestText({ messages: [message] }),
						)
						const [base, task] = texts
						const [candidate, reminder] = texts.slice(-2)
						expect(messages.map((m) => m.role)).toEqual([
							'user',
							'user',
							...Array.from({ length: j + 1 }, () => [
								'assistant',
								'user',
							]).flat(),
						])
						expect(base).toContain('本轮返修的完整现稿')
						expect(
							kernelRequestText(correction).match(/本轮返修的完整现稿/g),
						).toHaveLength(1)
						expect(task).toContain(fix)
						expect(candidate).toBe(incomplete(revisions[i], repairs - j))
						expect(drafts).toContainEqual(
							expect.objectContaining({
								text: '剧本草稿已提交，等待校验与落盘。',
								scriptDraft: candidate,
							}),
						)
						if (repairs - j === 2) {
							expect(candidate.length).toBeGreaterThan(8192)
							const draft = drafts.find(
								(entry) => entry.scriptDraft === candidate,
							)
							assert(draft)
							const page = await h.call('session.get', {
								workId,
								sessionId: writerSession.sessionId,
								beforeSeq: draft.seq + 1,
								limit: 1,
							})
							expect(page.entries).toEqual([draft])
						}
						expect(reminder).toContain('章末：原文没有按顺序完整覆盖')
						expect(reminder).toContain('保留候选稿中已经改对的内容')
						expect(reminder).toContain(fix)
						expect(reminder).toContain(extraFix(round))
						if (hasReturn) expect(reminder).toContain(returnFix(round))
						expect(reminder).not.toContain('本轮返修的完整现稿')
						for (const scene of now.split('\n\nscene '))
							expect(base).toContain(scene.replace('旧灯塔', '白灯塔'))
					}
					for (const req of [prep[2 + i], writer]) {
						const [base, task] = req.messages
							.slice(-2)
							.map((message) => kernelRequestText({ messages: [message] }))
						expect(base).toContain('本轮返修的完整现稿')
						expect(
							kernelRequestText(req).match(/本轮返修的完整现稿/g),
						).toHaveLength(1)
						for (const scene of now.split('\n\nscene '))
							expect(base).toContain(scene.replace('旧灯塔', '白灯塔'))
						expect(task).toContain('p0027: 海岸日记第27段。')
						expect(task).toContain('场景 12345678 / 句 #ac01 / 原文 p0003')
						expect(task).toContain('场景 87654321 / 句 #ac02 / 原文 p0008')
						expect(task.split(fix)).toHaveLength(2)
						expect(task).toContain(extraFix(round))
						expect(task).toContain(reviewSummary(round))
						if (hasReturn) {
							expect(task).toContain(returnSummary(round))
							expect(task).toContain(returnFix(round))
						}
					}
					expect(latest(prep[2 + i])).not.toContain('直接输出修正后的完整')
				}
				for (const writer of writers.slice(1)) {
					expect(writer.tools).toBeUndefined()
					expect(String(writer.messages[0].content)).not.toMatch(
						/edit_scene|crew_sync_report|crew_propose_downstream/,
					)
					expect(String(writer.messages[0].content)).toContain('本轮不开放工具')
					expect(String(writer.messages[0].content)).toContain(
						'NVS 剧本完整语法规范',
					)
				}
			} finally {
				await h.shutdown()
				p.close()
			}
		}
	},
)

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
