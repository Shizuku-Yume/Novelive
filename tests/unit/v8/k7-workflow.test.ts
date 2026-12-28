import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '../../../packages/creator/src/contract'
import { writePreferences } from '../../../packages/creator/src/domain/settings'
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

import { createHash } from 'node:crypto'
import { cp } from 'node:fs/promises'
import { projectFiles } from '@novelive/format/model'
import type { WorkflowStepDto } from '../../../packages/creator/src/contract/workflow'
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
} from '../../fixtures/crew-decisions'
import { kernelSse, kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import { journeyEpub } from '../../fixtures/source/polish-journey'
import {
	chapterId,
	pending,
	scene,
	start,
	volumeId,
	workId,
} from '../../fixtures/v8-k6'

const writer = {
	stepId: 'chapter_write',
	role: 'writer',
	enabled: true,
	gate: 'auto',
} as const
const review = {
	stepId: 'chapter_review',
	role: 'reviewer',
	enabled: true,
	gate: 'auto',
} as const
const paint = {
	stepId: 'chapter_paint',
	role: 'painter',
	enabled: true,
	gate: 'auto',
	maxRetries: 0,
} as const
const inspection = {
	stepId: 'chapter_inspect',
	role: 'art_supervisor',
	enabled: true,
	gate: 'auto',
} as const
const check = (stepId: string, requirement: string): WorkflowStepDto => ({
	stepId,
	kind: 'custom_check',
	role: 'reviewer',
	requirement,
	enabled: true,
	gate: 'auto',
	maxRetries: 0,
})
const first = check('check-context', '核对石桥与庭院的上下文')
const second = check('check-rhythm', '核对句尾节奏')
const handsOff = [
	{ stepId: 'outline', role: 'archivist', gate: 'auto', enabled: true },
	{
		stepId: 'first_chapter_visual',
		role: 'painter',
		gate: 'auto',
		enabled: true,
	},
	{ stepId: 'ch1_playtest', role: 'producer', gate: 'auto', enabled: true },
] as const
const off = [...noChapterModel, { ...inspection, enabled: false }] as const
const status = (project: DomainProject, stepId: string, chapter = chapterId) =>
	project.database
		.prepare(
			'SELECT status FROM workflow_step_state WHERE work_id=? AND scope_id=? AND step_id=?',
		)
		.get(workId, chapter, stepId)?.status
async function configure(
	h: Harness,
	project: DomainProject,
	steps: WorkflowStepDto[],
) {
	if (!project.store.getAsset(workId, 'main_visual')?.currentContent)
		await prepareVisualResult({ project, workId, volumeId })
	return h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: [...handsOff, ...steps],
	})
}
const lastText = (raw: string) =>
	JSON.stringify(JSON.parse(raw).messages.at(-1).content)

it('C28/C29/C30 · S17 · B04 有效职责、五个独立门禁、返修次数、依赖和四类预设往返，拒绝过期提交', () =>
	hostTest(async ({ call, create }) => {
		const { workId } = await create()
		const catalog = await call('workflow.presets.list', { workId })
		expect(catalog.presets.map((s) => s.name)).toEqual([
			'default',
			'full_auto',
			'refined',
		])
		expect(catalog.current).toBe('default')
		const full = await call('workflow.applyPreset', {
			workId,
			preset: 'full_auto',
		})
		expect(Object.values(full.manualChecks)).toEqual([
			false,
			false,
			false,
			false,
			false,
		])
		const refined = await call('workflow.applyPreset', {
			workId,
			preset: 'refined',
			planRevision: full.planRevision,
		})
		expect(refined.presetName).toBe('refined')
		expect(
			refined.steps.find((s) => s.stepId === 'chapter_publish'),
		).toMatchObject({ pauseAfter: true })
		expect(
			refined.steps.find((s) => s.stepId === 'chapter_review'),
		).toMatchObject({ maxReviewRounds: 5, maxRetries: 4 })
		const manualChecks = {
			outline: true,
			illustrations: false,
			style: false,
			characters: true,
			firstChapter: false,
		}
		const mixed = await call('workflow.update', {
			workId,
			scopeKind: 'work',
			planRevision: refined.planRevision,
			manualChecks,
			steps: [
				writer,
				first,
				{
					...review,
					maxReviewRounds: 47,
					modelBinding: 'writing',
					autoAccept: false,
				},
				{ ...paint, failurePolicy: 'stop_and_wait' },
				inspection,
			],
		})
		expect(mixed.manualChecks).toEqual(manualChecks)
		expect(
			mixed.steps.find((s) => s.stepId === 'chapter_review'),
		).toMatchObject({
			maxReviewRounds: 47,
			maxRetries: 46,
			modelBinding: 'writing',
			autoAccept: false,
			gate: 'manual',
		})
		expect(
			mixed.steps
				.filter((s) => s.allowedFailurePolicies.includes('use_placeholder'))
				.map((s) => s.stepId),
		).toEqual(['chapter_paint'])
		expect(mixed.steps.find((s) => s.stepId === first.stepId)).toMatchObject({
			requiredInputs: ['requirement', 'script'],
			dependsOn: ['chapter_write'],
		})
		mixed.steps.forEach((s, i) => {
			expect(s.order).toBe(i)
			expect(s.requiredInputs.length).toBeGreaterThan(0)
			expect(s.capabilities.length).toBeGreaterThan(0)
			expect(s.outputs.length).toBeGreaterThan(0)
			expect(s.completion).toBeTruthy()
		})
		const edited = await call('workflow.presets.list', { workId })
		expect(edited.modified).toBe(true)
		expect(edited.differences).toContain('chapter_review')
		await expect(
			call('workflow.applyPreset', {
				workId,
				preset: 'default',
				planRevision: refined.planRevision,
			}),
		).rejects.toMatchObject({ code: 'stale_revision' })
		for (const steps of [
			[inspection, paint],
			[{ ...writer, role: 'painter' as const }],
			[{ ...writer, failurePolicy: 'use_placeholder' as const }],
			[{ ...first, failurePolicy: 'keep_valid' as const }],
			[first, first],
			[{ ...review, maxRetries: 0, maxReviewRounds: 8 }],
			[{ ...writer, dependsOn: ['chapter_review'] }],
		]) {
			await expect(
				call('workflow.update', { workId, scopeKind: 'work', steps }),
			).rejects.toBeDefined()
			await expect(
				call('workflow.presets.save', { workId, name: '非法', steps }),
			).rejects.toBeDefined()
		}
		expect((await call('workflow.get', { workId })).planRevision).toBe(
			mixed.planRevision,
		)
		const named = await call('workflow.presets.save', {
			workId,
			name: '雨夜复核',
			planRevision: mixed.planRevision,
		})
		expect(named.steps.find((s) => s.stepId === first.stepId)).toMatchObject({
			requirement: first.requirement,
		})
		expect(
			(await call('workflow.applyPreset', { workId, preset: 'default' }))
				.presetName,
		).toBe('default')
		const restored = await call('workflow.applyPreset', {
			workId,
			preset: '雨夜复核',
		})
		expect(restored).toMatchObject({
			presetName: '雨夜复核',
			modified: false,
			manualChecks,
		})
		expect(
			restored.steps.find((s) => s.stepId === 'chapter_paint')?.failurePolicy,
		).toBe('stop_and_wait')
		expect(
			(await call('workflow.presets.list', { workId })).differences,
		).toEqual([])
	}))

// Use the live command handlers and inspect a fresh effective plan after each write.
it('92-5 · applying a chapter preset uses its own defaults without covering preparation', () =>
	hostTest(async ({ call, create }) => {
		const { workId } = await create()
		const chapters = (await call('crew.chapters', { workId })).rows
		const chapterId = chapters[1].chapterId
		const updated = await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				{ ...handsOff[0], gate: 'manual' },
				{
					...writer,
					gate: 'manual',
					autoAccept: false,
					pauseAfter: true,
					pauseNote: '全作复查',
					modelBinding: { providerId: 'local', modelId: 'writer' },
					maxRetries: 8,
				},
				{ ...paint, failurePolicy: 'stop_and_wait' },
				{
					stepId: 'chapter_publish',
					role: 'producer',
					enabled: true,
					gate: 'auto',
					pauseAfter: true,
				},
			],
		})
		for (const preset of ['full_auto', 'default'] as const) {
			await call('workflow.applyPreset', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				preset,
			})
			const effective = await call('workflow.get', { workId, chapterId })
			expect(effective.steps.slice(0, 3)).toEqual(updated.steps.slice(0, 3))
			expect(
				effective.steps.find((s) => s.stepId === writer.stepId),
			).toMatchObject({
				gate: 'auto',
				autoAccept: true,
				modelBinding: null,
				pauseAfter: false,
				pauseNote: '',
				maxRetries: 3,
				sourceScope: 'chapter',
			})
			expect(
				effective.steps.find((s) => s.stepId === paint.stepId),
			).toMatchObject({ failurePolicy: 'use_placeholder' })
			expect(effective.steps.some((s) => s.stepId === 'chapter_publish')).toBe(
				false,
			)
		}
		expect((await call('workflow.get', { workId })).steps).toEqual(
			updated.steps,
		)
		expect(
			(await call('workflow.get', { workId, chapterId: chapters[0].chapterId }))
				.steps,
		).toEqual(updated.steps)
	}))

it('92-5 · sparse chapter edits keep an inherited check in place without owning the writer', () =>
	hostTest(async ({ call, create }) => {
		const { workId } = await create()
		const chapterId = (await call('crew.chapters', { workId })).rows[1]
			.chapterId
		const workCheck = { ...first, modelBinding: 'fast' } as const
		const original = await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [writer, workCheck],
		})
		const chapterCheck = { ...first, requirement: '本章核查线索' }
		const override = {
			workId,
			scopeKind: 'chapter',
			scopeId: chapterId,
		} as const
		await call('workflow.update', { ...override, steps: [chapterCheck] })
		await call('workflow.update', {
			...override,
			steps: [chapterCheck, { ...paint, failurePolicy: 'stop_and_wait' }],
		})
		const effective = await call('workflow.get', { workId, chapterId })
		expect(effective.steps.map((s) => s.stepId)).toEqual(
			original.steps.map((s) => s.stepId),
		)
		expect(
			effective.steps
				.filter((s) => s.sourceScope === 'chapter')
				.map((s) => s.stepId),
		).toEqual([first.stepId, paint.stepId])
		expect(
			effective.steps.find((s) => s.stepId === first.stepId),
		).toMatchObject({
			requirement: chapterCheck.requirement,
			modelBinding: 'fast',
			dependsOn: [writer.stepId],
		})
		expect(
			effective.steps.find((s) => s.stepId === paint.stepId)?.failurePolicy,
		).toBe('stop_and_wait')
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				{ ...writer, pauseAfter: true, modelBinding: 'writing' },
				workCheck,
			],
		})
		expect(
			(await call('workflow.get', { workId, chapterId })).steps.find(
				(s) => s.stepId === writer.stepId,
			),
		).toMatchObject({
			sourceScope: 'work',
			pauseAfter: true,
			modelBinding: 'writing',
		})
	}))

it('B04/B05 默认先核对目录和原图；全自动仍由资料员记录筛选结论、采用画风并发布', () =>
	hostTest(async ({ root, call }) => {
		const sourcePath = join(root, '庭院.epub')
		await writeFile(sourcePath, await journeyEpub())
		const book = await call('import.file', {
			sourcePath,
			title: '庭院',
			folder: root,
		})
		if (book.status !== 'ready') throw Error('未建档')
		const { workId, projectDir } = book
		{
			using seed = await DomainProject.open(projectDir)
			await readyOutline(seed, workId)
			await authorChapters(seed, workId)
		}
		for (const preset of ['default', 'full_auto'] as const)
			for (const mode of ['record', 'strict'] as const) {
				const base = join(root, preset)
				const target = join(base, mode, 'project')
				await cp(projectDir, target, { recursive: true })
				using project = await DomainProject.open(target)
				const h = crewHarness(base, mode, new Map([[workId, project]]))
				try {
					const plan = await h.call('workflow.applyPreset', { workId, preset })
					expect(Object.values(plan.manualChecks)).toEqual(
						Array(5).fill(preset === 'default'),
					)
					if (preset === 'full_auto') {
						const work = project.store.getWork(workId)
						assert(work, '自动流程的导入副本应保留作品')
						await prepareVisualResult({
							project,
							workId,
							volumeId: work.volumeId,
						})
						await h.call('workflow.update', {
							workId,
							scopeKind: 'work',
							steps: [...off, ...handsOff],
						})
					}
					await h.call('crew.start', { workId })
					await h.idle()
					if (preset === 'default') {
						const item = await h.item(workId)
						expect(item.decisionRef.decisionKind).toBe('outline')
						const outline = await h.call('workflow.outline.get', { workId })
						await h.call(
							'session.proposal.resolve',
							bindDecision(item.decisionRef, {
								baseRevisions: outline.baseRevisions,
							}),
						)
						await h.idle()
						expect((await h.item(workId)).decisionRef.decisionKind).toBe(
							'screen_illustrations',
						)
					} else {
						const images = (
							await h.call('canvas.get', { workId, kind: 'illustrations' })
						).illustrations
						expect(
							images?.map((i) => [i.keep, i.screenedBy, i.category, i.note]),
						).toEqual([
							[true, undefined, '未分类', ''],
							[true, undefined, '未分类', ''],
						])
						expect(
							project.store.getAsset(workId, 'main_visual')?.currentContent
								?.contentId,
						).toBeTruthy()
						expect(
							project.store.listChapters(workId).some((c) => c.published),
						).toBe(true)
					}
					expect(h.requests.length).toBeGreaterThan(0)
				} finally {
					await h.shutdown()
				}
			}
	}))

it('S18/S19 · C29 单章跳步及两个同职务检查依次读取真实成果，结论重启后仍独立，有效回执才能沿用', () =>
	replayScenario(
		async (h, p) => {
			await configure(h, p, [...off])
			const updated = await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [
					{ ...writer, enabled: false },
					first,
					second,
					{ ...review, enabled: false },
				],
			})
			expect(
				updated.steps
					.filter((s) => s.kind === 'custom_check')
					.map((s) => s.stepId),
			).toEqual([first.stepId, second.stepId])
			expect(
				(
					await h.call('workflow.get', { workId, chapterId: 'ch-2' })
				).steps.some((s) => s.kind === 'custom_check'),
			).toBe(false)
			const queue = await start(h)
			expect(queue.entries[0].state, JSON.stringify(queue)).toBe('done')
			const checks = h.requests.filter((raw) =>
				lastText(raw).includes('只读检查'),
			)
			expect(checks).toHaveLength(2)
			expect(lastText(checks[0])).toContain('灯下，雨声渐远。')
			expect(lastText(checks[1])).toContain('庭院上下文一致')
			expect(JSON.parse(checks[0]).tools ?? []).toHaveLength(0)
			expect(status(p, first.stepId)).toBe('completed')
			expect(status(p, second.stepId)).toBe('completed')
			expect(status(p, 'chapter_review')).toBe('disabled')
			expect(status(p, first.stepId, 'ch-2')).toBeUndefined()
			await h.restart()
			const saved = await h.call('workflow.get', { workId, chapterId })
			const receipts = saved.steps.filter((s) => s.check)
			expect(receipts.map((s) => s.check?.summary)).toEqual([
				'庭院上下文一致',
				'句尾节奏一致',
			])
			expect(receipts[0].allowedFailurePolicies).toContain('keep_valid')
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [{ ...first, failurePolicy: 'keep_valid' }, second],
			})
			p.store.updateChapterStatus(workId, chapterId, 'pending', {
				bumpRevision: true,
				published: false,
			})
			const invalid = await h.call('workflow.get', { workId, chapterId })
			expect(
				invalid.steps.find((s) => s.stepId === first.stepId)
					?.allowedFailurePolicies,
			).not.toContain('keep_valid')
			await expect(
				h.call('workflow.update', {
					workId,
					scopeKind: 'chapter',
					scopeId: chapterId,
					steps: [{ ...first, failurePolicy: 'keep_valid' }],
				}),
			).rejects.toBeDefined()
		},
		() => ({
			offlineTurn(_n, body) {
				const input = lastText(body)
				if (input.includes('只读检查'))
					return textSse({
						verdict: 'pass',
						summary: input.includes('只读检查：核对句尾')
							? '句尾节奏一致'
							: '庭院上下文一致',
					})
			},
		}),
	))

it('一章的分镜出错不拖住后面的章，重试只补这一章', () => {
	const broken = true
	return replayScenario(
		async (h, p) => {
			await configure(h, p, [...off])
			const direct = (
				await h.call('workflow.get', { workId, chapterId })
			).steps.find((s) => s.stepId === 'chapter_direct')
			assert(direct)
			await h.call('workflow.update', {
				workId,
				scopeKind: 'chapter',
				scopeId: chapterId,
				steps: [
					{
						stepId: direct.stepId,
						role: direct.role,
						enabled: true,
						gate: direct.gate,
					},
				],
			})
			const published = (id: string) =>
				p.store.getChapter(workId, id)?.published
			const queue = await start(h)
			expect(queue.entries[0].state).toBe('needs_attention')
			expect(p.store.getWork(workId)?.status).toBe('needs_attention')
			expect([published(chapterId), published('ch-2')]).toEqual([false, true])
		},
		() => ({
			offlineTurn(_n, raw) {
				if (broken && lastText(raw).includes('舞台分镜调度'))
					return new Response('{"error":{"message":"odd request"}}', {
						status: 400,
						headers: { 'content-type': 'application/json' },
					})
			},
		}),
	)
})

it('S19 自定义检查未明确给出结论则按本步重试，上限后不发布', () =>
	replayScenario(async (h, p) => {
		await configure(h, p, [...off, { ...first, maxRetries: 1 }])
		expect((await start(h)).entries[0].state).toBe('needs_attention')
		expect(
			h.requests.filter((raw) => lastText(raw).includes('只读检查')),
		).toHaveLength(2)
		expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
		const row = (
			await h.call('workflow.get', { workId, chapterId })
		).steps.find((s) => s.stepId === first.stepId)
		expect(row?.check).toMatchObject({
			requirement: first.requirement,
			verdict: 'missing',
		})
		expect(status(p, first.stepId)).toBe('failed')
	}))

for (const verdict of ['missing', 'revise', 'pass', '补交'] as const)
	it('C28 零次返修仍执行一次审稿，按本轮实交结论判定：' + verdict, () =>
		replayScenario(
			async (h, p) => {
				await configure(
					h,
					p,
					off.map((s) =>
						s.stepId === 'chapter_review' ? { ...review, maxRetries: 0 } : s,
					),
				)
				writePreferences(p, workId, {
					writerOverride: {
						style: '',
						constraints: '',
						replacements: [
							{ find: '细雨', replace: '雨丝' },
							{ find: '夜', replace: '晚', enabled: false },
						],
					},
				})
				await start(h)
				const input = h.requests.filter((raw) =>
					lastText(raw).includes('请审校章节'),
				)
				// 审稿知道哪些写法是创作者要的，才不会当成错字改回去。
				expect(lastText(input[0])).toContain('「细雨」→「雨丝」')
				expect(lastText(input[0])).not.toContain('「夜」')
				const approved = verdict !== 'missing'
				expect(input).toHaveLength(approved ? 2 : 1)
				expect(status(p, 'chapter_review')).toBe(
					approved ? 'completed' : 'failed',
				)
				expect(p.store.getChapter(workId, chapterId)?.published).toBe(approved)
			},
			() => ({
				offlineTurn(_n, raw) {
					const prompt = lastText(raw)
					if (
						verdict === '补交'
							? prompt.includes('调用 review_submit 补交')
							: prompt.includes('请审校章节') && verdict !== 'missing'
					)
						return kernelSseTurn('核实本章。', [
							{
								name: 'review_submit',
								args: {
									chapterId: prompt.includes('（ch-2）') ? 'ch-2' : chapterId,
									verdict: verdict === '补交' ? 'pass' : verdict,
									summary: '已与原文核对。',
									issues: [],
								},
							},
						])
					return textSse('审校通过。')
				},
			}),
		),
	)

it('S20 章末停顿在正式发布后产生真实检查点，不抢跑下一章', () =>
	replayScenario(async (h, p) => {
		await configure(h, p, [
			...off,
			{
				stepId: 'chapter_publish',
				role: 'producer',
				enabled: true,
				gate: 'auto',
				pauseAfter: true,
				pauseNote: '核对句尾',
			},
		])
		await start(h)
		const checkpoint = await h.item()
		expect(checkpoint.decisionRef.decisionKind).toBe('checkpoint')
		const { entries } = await h.call('session.get', {
			workId,
			sessionId: checkpoint.sessionId,
		})
		expect(
			entries.find(
				(entry) =>
					entry.card?.kind === 'proposal' &&
					entry.card.status === 'pending_confirm',
			)?.card?.summary,
		).toContain('核对句尾')
		expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
		expect(p.store.getChapter(workId, 'ch-2')?.published).toBe(false)
		expect(status(p, 'chapter_publish')).toBe('waiting')
		expect(status(p, 'chapter_write', 'ch-2')).toBeUndefined()
	}))

for (const failurePolicy of ['stop_and_wait', 'use_placeholder'] as const)
	it('C29 同一出图失败按策略处理，验 DB 和实际正式文件：' + failurePolicy, () =>
		replayScenario(async (h, p) => {
			const assetId = 'cg-bridge'
			// Adopt the unrelated style first: any subsequent image file is a target write.
			const style = await prepareVisualResult({ project: p, workId, volumeId })
			await h.call('bibleAssets.adoptCandidate', {
				workId,
				assetId: 'main_visual',
				candidateId: style.candidate.candidateId,
				targetRevision: style.asset.revision,
			})
			const old = pending(p, assetId)
			await scene(p, '@cg cg-bridge\n: 雨落。 #aaaa')
			await configure(
				h,
				p,
				off.map((s) =>
					s.stepId === 'chapter_paint' ? { ...paint, failurePolicy } : s,
				),
			)
			const files = async () =>
				(await readdir(p.root, { recursive: true }))
					.filter((s) => /\.(?:png|webp|jpe?g)$/i.test(s))
					.sort()
			const before = await files()
			const queue = await start(h)
			expect(
				h.requests.some((raw) => lastText(raw).includes('art_paint')),
			).toBe(true)
			const asset = p.store.getAsset(workId, assetId)
			assert(asset, '绘制失败后仍应保留素材记录')
			const receipt = p.database
				.prepare(
					'SELECT placeholder_ref FROM asset WHERE work_id=? AND asset_id=?',
				)
				.get(workId, assetId)?.placeholder_ref
			expect(status(p, 'chapter_paint')).toBe('failed')
			const { items } = await h.call('crew.items', { workId, status: 'open' })
			const issue = items.find((item) => item.target.id === assetId)
			const { steps } = await h.call('workflow.chapter.chain', {
				workId,
				chapterId,
			})
			const step = steps.find((item) => item.stepId === 'chapter_paint')
			const kind =
				failurePolicy === 'use_placeholder' ? 'placeholder' : undefined
			expect(issue?.issueKind).toBe(kind)
			expect(step?.issueKind).toBe(kind)
			expect(
				queue.entries.find((entry) => entry.workId === workId)?.issueKind,
			).toBe(kind)
			if (failurePolicy === 'stop_and_wait') {
				expect(asset.currentContent).toBeNull()
				expect(receipt).toBeNull()
				expect(await p.exists(old.filePath)).toBe(false)
				expect(await files()).toEqual(before)
				expect(status(p, 'chapter_publish')).toBeUndefined()
				expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
			} else {
				expect(receipt).toBeTruthy()
				const content = asset.currentContent
				assert(content, '继续制作时应有可读的占位图')
				expect(JSON.parse(String(receipt))).toEqual(content)
				const data = await p.readFile(content.path)
				expect(data.subarray(8, 12).toString()).toBe('WEBP')
				expect(content.contentId).toContain(
					createHash('sha256').update(data).digest('hex'),
				)
				expect(asset.status).not.toBe('drawn')
				expect(status(p, 'chapter_publish')).toBeDefined()
				expect(status(p, 'chapter_inspect')).not.toBe('completed')
			}
		}),
	)

for (const valid of [false, true] as const)
	it(
		'C28 编剧纯文本回合不开放工具，按剧本交付凭据判定完成并在失败时保留可读原因：' +
			(valid ? '交付通过' : '未交付拦停'),
		() =>
			replayScenario(
				async (h, p) => {
					// 清除夹具预置剧本，验证编剧按真实交付凭据判定完成。
					for (const c of p.store.listChapters(workId)) {
						const doc = await p.readOptional(projectFiles.chapter(c))
						if (doc)
							await p.write(projectFiles.chapter(c), { ...doc, sceneIds: [] })
					}
					await configure(
						h,
						p,
						off.map((s) =>
							s.stepId === 'chapter_write'
								? writer
								: s.stepId === 'chapter_review'
									? { ...review, maxRetries: 0 }
									: s,
						),
					)
					const queue = await start(h)
					const writeRequests = h.requests.filter((raw) =>
						JSON.stringify(JSON.parse(raw).messages).includes(
							'# 编剧（Writer）',
						),
					)
					expect(writeRequests.length).toBeGreaterThan(0)
					for (const raw of writeRequests)
						expect(JSON.parse(raw).tools ?? []).toEqual([])
					if (!valid) {
						expect(status(p, 'chapter_write')).toBe('failed')
						expect(status(p, 'chapter_review')).toBeUndefined()
						expect(p.store.getChapter(workId, chapterId)?.status).toBe(
							'needs_attention',
						)
						expect(p.store.getChapter(workId, chapterId)?.published).toBe(false)
						expect(queue.entries[0]).toMatchObject({
							state: 'needs_attention',
							reason: '编剧未交付有效的本章剧本，请检查编剧输出后重试。',
						})
						const row = p.database
							.prepare(
								'SELECT output_ref FROM workflow_step_state WHERE work_id=? AND scope_id=? AND step_id=?',
							)
							.get(workId, chapterId, 'chapter_write')
						expect(row?.output_ref).toBe(
							'编剧未交付有效的本章剧本，请检查编剧输出后重试。',
						)
					} else {
						expect(status(p, 'chapter_write')).toBe('completed')
						expect(status(p, 'chapter_review')).toBe('completed')
						expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
						expect(queue.entries[0].state).toBe('done')
					}
				},
				() => ({
					offlineTurn(_n, raw) {
						const body = JSON.parse(raw)
						const all = JSON.stringify(body.messages)
						const tools: string[] = (body.tools ?? []).map(
							(t: { function?: { name?: string } }) => t.function?.name ?? '',
						)
						if (tools.includes('review_submit')) {
							if (
								body.messages.some((m: { role?: string }) => m.role === 'tool')
							)
								return textSse('审校通过。')
							return kernelSseTurn('核实本章。', [
								{
									name: 'review_submit',
									args: {
										chapterId: all.includes('（ch-2）') ? 'ch-2' : chapterId,
										verdict: 'pass',
										summary: '已核对原文与剧本。',
										issues: [],
									},
								},
							])
						}
						if (valid && !tools.length && all.includes('# 编剧（Writer）')) {
							return textSse(
								'scene 雨夜庭院\nsource p0001-p0001\n\n: 灯下，雨声渐远。',
							)
						}
						return textSse('已完成当前处理。')
					},
				}),
			),
	)

it('W3/W4 · 二审仍退回，接受现稿发布；试玩意见只返修本章并重新确认', () =>
	replayScenario(
		async (h, p) => {
			await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
			await prepareVisualResult({ project: p, workId, volumeId })
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: [
					...handsOff.map((s) =>
						s.stepId === 'ch1_playtest' ? { ...s, gate: 'manual' as const } : s,
					),
					...off.map((s) =>
						s.stepId === 'chapter_write'
							? writer
							: s.stepId === 'chapter_review'
								? { ...review, maxReviewRounds: 2 }
								: s,
					),
				],
			})
			await start(h)
			const adjudication = (await h.item()).decisionRef
			expect(adjudication).toMatchObject({
				decisionKind: 'checkpoint',
				target: { chapterId },
			})
			const writes = () =>
				h.requests.filter((raw) => {
					const { messages } = JSON.parse(raw)
					return (
						String(messages[0].content).includes('Writer）') &&
						messages.at(-1).role !== 'tool'
					)
				})
			expect(writes()).toHaveLength(2)
			await h.call('session.proposal.resolve', bindDecision(adjudication))
			await h.idle()
			expect(writes()).toHaveLength(2)
			expect(p.store.getChapter(workId, chapterId)?.published).toBe(true)
			const play = (await h.item()).decisionRef
			expect(play).toMatchObject({
				decisionKind: 'playtest',
				target: { chapterId },
			})
			const reason = '试玩时结尾缺少钟声，请补上。'
			await h.call('session.proposal.resolve', {
				...bindDecision(play),
				decision: 'return',
				reason,
			})
			await h.idle()
			const updated = (await h.item()).decisionRef
			expect(updated).toMatchObject({
				decisionKind: 'playtest',
				target: { chapterId },
			})
			expect(updated.proposalId).not.toBe(play.proposalId)
			expect(writes()).toHaveLength(3)
			expect(writes()[2]).toContain(reason)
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
				limit: 100,
			})
			expect(
				entries.some(
					(e) => e.messageRole === 'user' && e.text?.includes(reason),
				),
			).toBe(true)
		},
		() => {
			let drafts = 0
			let rounds = 0
			return {
				offlineTurn(_n, raw) {
					const { messages } = JSON.parse(raw)
					const system = String(messages[0].content)
					if (system.includes('Writer notes'))
						return textSse('备料：庭院只留清晰的声音。')
					if (system.includes('Writer）')) {
						if (messages.at(-1).role === 'tool') return textSse('已改好。')
						const line = `: ${['雨落下。', '风起了。', '传来钟声。'][drafts++]}`
						const id = lastText(raw).match(/--- 场景 ([0-9a-f]{8})/u)?.[1]
						return id
							? kernelSse('edit_scene', {
									chapterId,
									sceneId: id,
									mode: 'replace_lines',
									edits: [{ lineId: 'ac01', newLine: line }],
								})
							: textSse(`scene 雨中庭院\nsource p0001-p0001\n\n${line} #ac01`)
					}
					if (lastText(raw).includes('请审校章节')) {
						const verdict = ++rounds <= 2 ? 'revise' : 'pass'
						return kernelSseTurn('核实本章。', [
							{
								name: 'review_submit',
								args: {
									chapterId,
									verdict,
									summary: '核对庭院里的声音。',
									issues:
										verdict === 'pass'
											? []
											: [
													{
														category: 'fidelity',
														severity: 'critical',
														description: '钟声与原文相反。',
														suggestion: '按原文改。',
													},
												],
								},
							},
						])
					}
					return textSse('已完成当前处理。')
				},
			}
		},
	))
