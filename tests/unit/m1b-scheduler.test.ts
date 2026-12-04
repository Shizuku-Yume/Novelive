import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { listChapterStepRecords } from '../../packages/creator/src/agent/trace'
import {
	approvePending,
	ChatStore,
} from '../../packages/creator/src/chat/store'
import { productionSnapshotSchema } from '../../packages/creator/src/contract/production'
import { productionQueueSchema } from '../../packages/creator/src/contract/queue'
import { testTextConnection } from '../../packages/creator/src/models/text'
import { ArtProduction } from '../../packages/creator/src/pipeline/art'
import { Project } from '../../packages/creator/src/project'
import { recoverProductionCheckpoints } from '../../packages/creator/src/project/production-checkpoint'
import {
	ChapterScheduler,
	ProductionTaskError,
} from '../../packages/creator/src/scheduler/chapter'
import { readQueueWork } from '../../packages/creator/src/scheduler/work-queue'
import { SpendBudgetError } from '../../packages/creator/src/usage/spend'
import {
	formatVersion,
	type ImageQueueItem,
	projectFiles,
} from '../../packages/format/src/model'
import { configuration } from '../fixtures/cassettes/m1b-gate/fixture'
import { ref, scope, series } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'

const workId = ref.workId
const validate = compile(productionSnapshotSchema)
const cg = (assetId: string): ImageQueueItem => ({ assetId, kind: 'cg' })

let directory: string
let root: string
let project: Project
let scheduler: ChapterScheduler | undefined

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-scheduler-'))
	root = join(directory, 'project')
	project = await Project.create(root, series)
	project.tasks.registerWork({ workId, title: series.title })
})
afterEach(async () => {
	scheduler?.dispose()
	scheduler = undefined
	project.close()
	await rm(directory, { recursive: true, force: true })
})

function open(worker: ScriptedWorker, imageConcurrency?: number) {
	scheduler = new ChapterScheduler(project.database, worker, {
		imageConcurrency,
	})
	return scheduler
}

function snapshot(target = scheduler) {
	const value = target?.snapshot(workId)
	const result = validate.validate(value)
	expect(result.ok).toBe(true)
	return value as NonNullable<typeof value>
}

function row<T>(sql: string, ...params: string[]) {
	return project.database.prepare(sql).get(...params) as T
}

async function throughConfirmations(target: ChapterScheduler) {
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().phase).toBe('confirm-first')
	target.continue(workId)
}

test('redo approval commits with the queue update and cannot enqueue again', async () => {
	const worker = new ScriptedWorker()
	const queue = open(worker)
	queue.start(workId, ['ch1'])
	queue.confirmVisual(workId)
	await queue.idle()
	expect(snapshot().chapters[0]?.status).toBe('published')
	const store = new ChatStore(project.database, workId)
	const { proposal } = store.recordStandaloneProposal(
		{
			id: 'redo-approval',
			workId,
			sessionId: null,
			prompt: 'Redo',
			chapterIds: ['ch1'],
			status: 'pending',
			payload: {
				kind: 'redoChapter',
				chapterId: 'ch1',
				expectedRevision: 'test',
			},
		},
		{ path: 'test', revision: 'test' },
	)
	expect(() =>
		queue.redoChapter(workId, 'ch1', () => {
			throw new Error('approval write failed')
		}),
	).toThrow('approval write failed')
	expect(snapshot().chapters[0]?.status).toBe('published')
	expect(store.proposal(proposal.id).proposal.status).toBe('pending')
	queue.redoChapter(workId, 'ch1', (db) => approvePending(db, proposal))
	await queue.idle()
	expect(store.proposal(proposal.id).proposal.status).toBe('approved')
	expect(() =>
		queue.redoChapter(workId, 'ch1', (db) => approvePending(db, proposal)),
	).toThrow('提议已处理')
	await queue.idle()
	expect(worker.calls.filter((call) => call === 'write:ch1')).toHaveLength(2)
	expect(snapshot().chapters[0]?.status).toBe('published')
})

test('two confirmation points gate chapter production', async () => {
	const worker = new ScriptedWorker({
		ch1: [{ assetId: 'traveler/default', kind: 'character' }],
		ch2: [cg('cg-door')],
	})
	const target = open(worker)
	expect(target.start(workId, ['ch1', 'ch2'], [cg('cg-key')])).toMatchObject({
		phase: 'confirm-visual',
		status: 'confirm',
	})
	await target.idle()
	expect(worker.calls).toEqual(['draw:cg-key'])

	target.confirmVisual(workId)
	await target.idle()
	expect(worker.calls).not.toContain('write:ch2')
	expect(snapshot()).toMatchObject({
		phase: 'confirm-first',
		status: 'confirm',
		chapters: [
			{ chapterId: 'ch1', status: 'published', priority: true },
			{ chapterId: 'ch2', status: 'waiting', priority: false },
		],
	})

	target.continue(workId)
	await target.idle()
	expect(snapshot()).toMatchObject({
		phase: 'done',
		status: 'idle',
		chapters: [{ status: 'published' }, { status: 'published' }],
	})
})

test('writes the next chapter while images draw, dedupes assets, draws bases first within the concurrency limit', async () => {
	const worker = new ScriptedWorker({
		ch1: [{ assetId: 'traveler/default', kind: 'character' }],
		ch2: [
			{ assetId: 'yard/night', kind: 'variant', baseAssetId: 'yard/day' },
			{ assetId: 'yard/day', kind: 'location' },
			{ assetId: 'room/day', kind: 'location' },
			...['cg-a', 'cg-b', 'cg-c', 'cg-d', 'cg-e'].map(cg),
		],
		ch3: [
			{ assetId: 'traveler/default', kind: 'character' },
			{ assetId: 'room/day', kind: 'location' },
		],
	})
	const target = open(worker, 3)
	target.start(workId, ['ch1', 'ch2', 'ch3'])
	worker.hold('draw:room/day')
	await throughConfirmations(target)

	await vi.waitFor(() => expect(worker.calls).toContain('stage:ch3'))
	expect(snapshot().chapters[1]).toMatchObject({
		status: 'producing',
		step: 'draw',
	})
	worker.release('draw:room/day')
	await target.idle()

	expect(worker.count('draw:traveler/default')).toBe(1)
	expect(worker.count('draw:room/day')).toBe(1)
	expect(
		row<{ n: number }>(
			"SELECT COUNT(*) AS n FROM task WHERE kind = 'image' AND ref_id = 'room/day'",
		).n,
	).toBe(1)
	expect(worker.calls.indexOf('draw:yard/day')).toBeLessThan(
		worker.calls.indexOf('draw:yard/night'),
	)
	// Base assets draw 2 concurrent candidates each and occupy two generation
	// slots (spec §4.6); with concurrency 3 the most parallel draws is one base
	// plus one single-slot variant — never three unweighted draws as before.
	expect(worker.maxDrawing).toBe(2)
	expect(snapshot().phase).toBe('done')
})

test('prioritized chapters jump the chapter pipeline and link through the preview summary', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2', 'ch3', 'ch4'])
	expect(
		target.prioritizeChapter(workId, 'ch3').chapters.map((c) => c.priority),
	).toEqual([true, false, true, false])
	await throughConfirmations(target)
	await target.idle()

	expect(worker.calls.filter((call) => call.startsWith('write:'))).toEqual([
		'write:ch1',
		'write:ch3',
		'write:ch2',
		'write:ch4',
	])
	expect(Object.fromEntries(worker.links)).toEqual({
		ch1: 'none',
		ch3: 'preview-summary',
		ch2: 'previous',
		ch4: 'previous',
	})
})

test('stop cancels queued work, aborts running calls, and continue reruns only what was cut off', async () => {
	const worker = new ScriptedWorker({ ch2: [cg('cg-a'), cg('cg-b')] })
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2', 'ch3', 'ch4'])
	worker.hold('draw:cg-b')
	worker.hold('write:ch3')
	await throughConfirmations(target)
	await vi.waitFor(() =>
		expect(worker.calls).toEqual(
			expect.arrayContaining(['write:ch3', 'draw:cg-b']),
		),
	)

	expect(target.stop(workId)).toEqual({
		workId,
		mode: 'immediate',
		cancelledQueued: 2,
		abortedRunning: 2,
	})
	expect(worker.aborted.sort()).toEqual(['draw:cg-b', 'write:ch3'])
	worker.release('draw:cg-b')
	worker.release('write:ch3')
	await target.idle()
	expect(snapshot()).toMatchObject({ phase: 'producing', status: 'stopped' })
	expect(
		row<{ status: string }>("SELECT status FROM asset WHERE asset_key = 'cg-b'")
			.status,
	).toBe('pending')

	target.continue(workId)
	await target.idle()
	expect(snapshot().phase).toBe('done')
	expect(worker.count('draw:cg-a')).toBe(1)
	expect(worker.count('draw:cg-b')).toBe(2)
	expect(worker.count('write:ch3')).toBe(2)
	expect(worker.count('write:ch2')).toBe(1)
	expect(
		target
			.runLog(workId)
			.filter((run) => run.status === 'interrupted')
			.map((run) => [run.ref, run.steps.at(-1)?.status])
			.sort(),
	).toEqual([
		['cg-b', 'cancelled'],
		['ch3', 'cancelled'],
	])
})

test('a failed chapter pauses the work until it is retried and resumes from the failed step', async () => {
	const worker = new ScriptedWorker({ ch2: [cg('cg-x')] })
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2', 'ch3'])
	// write:ch1 fails once transiently and recovers inside the scheduler's
	// transient retry allowance; ch2 burns every transient retry and blocks;
	// ch3 fails final at review. Text moderation no longer re-runs the
	// chapter desensitized (spec §4.9): the write step rewrites only the
	// blocked scene internally, so no text step ever carries the flag.
	worker.script('write:ch1', new ProductionTaskError('transient', 'reset'))
	worker.script(
		'write:ch2',
		new ProductionTaskError('transient', 'reset'),
		new ProductionTaskError('transient', 'reset'),
	)
	worker.script('review:ch2', new ProductionTaskError('transient', 'reset'))
	worker.script(
		'review:ch3',
		new ProductionTaskError('final', '审稿结果无法解析'),
	)
	worker.hold('draw:cg-x')
	await throughConfirmations(target)
	await vi.waitFor(() => expect(snapshot().blockedChapterId).toBe('ch3'))

	expect(worker.desensitized).toEqual([])
	expect(worker.count('write:ch2')).toBe(3)
	expect(snapshot()).toMatchObject({
		status: 'stopped',
		chapters: [
			{ status: 'published' },
			{ status: 'producing', step: 'draw' },
			{
				status: 'producing',
				step: 'review',
				issue: { kind: 'unknown', detail: '审稿结果无法解析' },
			},
		],
	})
	worker.release('draw:cg-x')
	await target.idle()
	expect(snapshot().chapters[1]).toMatchObject({ status: 'published' })

	target.stop(workId)
	target.continue(workId)
	await target.idle()
	expect(
		row<{ pause_reason: string }>('SELECT pause_reason FROM work').pause_reason,
	).toBe('chapter_failed')

	target.retryChapter(workId, 'ch3')
	await target.idle()
	expect(snapshot()).toMatchObject({
		phase: 'done',
		chapters: [{}, {}, { status: 'published' }],
	})
	expect(snapshot().chapters[2]?.issue).toBeUndefined()
	expect(worker.count('write:ch3')).toBe(1)
	expect(worker.count('review:ch3')).toBe(2)
})

test('a placeholder after retry does not surface the resolved chapter failure', async () => {
	const worker = new ScriptedWorker({ ch2: [cg('cg-retry')] })
	const target = open(worker)
	worker.script('write:ch2', new ProductionTaskError('final', '写作请求失败'))
	worker.script('draw:cg-retry', { status: 'placeholder', issue: '素材损坏' })
	target.start(workId, ['ch1', 'ch2'])
	await throughConfirmations(target)
	await target.idle()
	expect(snapshot().chapters[1]?.issue).toEqual({
		kind: 'unknown',
		detail: '写作请求失败',
	})

	target.retryChapter(workId, 'ch2')
	await target.idle()
	expect(snapshot().chapters[1]).toMatchObject({
		status: 'published',
		issue: { kind: 'placeholder', count: 1 },
	})
	expect(target.runLog(workId)).toContainEqual(
		expect.objectContaining({ ref: 'ch2', status: 'needs_attention' }),
	)
})

test('local matting unavailable publishes with the reason on each affected chapter', async () => {
	const sprite = { assetId: 'hero/default', kind: 'character' } as const
	const worker = new ScriptedWorker({ ch1: [sprite], ch2: [sprite] })
	const target = open(worker)
	const issue = '本地去背景不可用；请使用可返回透明底的图片模型。'
	worker.script('draw:hero/default', {
		status: 'placeholder',
		reason: 'matting_unavailable',
		issue,
	})
	target.start(workId, ['ch1', 'ch2'])
	await throughConfirmations(target)
	await target.idle()

	for (const chapter of snapshot().chapters)
		expect(chapter).toMatchObject({
			status: 'published',
			issue: { kind: 'matting_unavailable', count: 1, detail: issue },
		})
	expect(target.runLog(workId)).toContainEqual(
		expect.objectContaining({
			ref: 'hero/default',
			status: 'done',
			errorType: 'matting_unavailable',
			errorMessage: issue,
		}),
	)
})

test('image failures fall back to placeholders but unsupported capabilities pause the work', async () => {
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'hero/default', kind: 'character' },
			{
				assetId: 'hero/default/smile',
				kind: 'expression',
				baseAssetId: 'hero/default',
			},
			cg('cg-a'),
			cg('cg-b'),
		],
		ch2: [cg('cg-c'), { assetId: 'hero/default', kind: 'character' }],
	})
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2'])
	worker.script('draw:hero/default', {
		status: 'placeholder',
		issue: '立绘没通过视觉审核',
	})
	const reset = new ProductionTaskError('transient', 'overloaded')
	worker.script('draw:cg-a', reset, reset, reset)
	worker.script('draw:cg-b', new ProductionTaskError('moderation', 'refused'))
	worker.script('draw:cg-c', {
		status: 'unsupported',
		issue: '图片接口不支持透明底',
	})
	target.confirmVisual(workId)
	await target.idle()

	expect(snapshot()).toMatchObject({
		phase: 'confirm-first',
		chapters: [
			{ status: 'published', issue: { kind: 'placeholder', count: 3 } },
			{ status: 'waiting' },
		],
	})
	expect(worker.count('draw:hero/default/smile')).toBe(0)
	expect(worker.count('placeholder:hero/default/smile')).toBe(1)
	expect(worker.count('placeholder:cg-a')).toBe(1)
	expect(worker.count('draw:cg-a')).toBe(3)
	expect(worker.desensitized).toEqual(['draw:cg-b'])

	target.continue(workId)
	await target.idle()
	expect(snapshot()).toMatchObject({
		phase: 'producing',
		status: 'stopped',
		chapters: [
			{},
			{
				status: 'producing',
				step: 'draw',
				issue: { kind: 'unknown', detail: '图片接口不支持透明底' },
			},
		],
	})
	expect(worker.count('draw:cg-c')).toBe(1)
	expect(
		row<{ status: string }>("SELECT status FROM asset WHERE asset_key = 'cg-c'")
			.status,
	).toBe('failed')
	expect(
		row<{ pause_reason: string }>('SELECT pause_reason FROM work').pause_reason,
	).toBe('image_unsupported')

	target.continue(workId)
	await target.idle()
	expect(snapshot()).toMatchObject({
		phase: 'done',
		chapters: [{}, { status: 'published' }],
	})
	expect(snapshot().chapters[1]?.issue).toEqual({
		kind: 'placeholder',
		count: 1,
	})
	expect(worker.count('draw:hero/default')).toBe(1)
})

test('Continue repairs a reasoning-limit placeholder and resumes the task that paused the work', async () => {
	const worker = new ScriptedWorker({
		ch1: [cg('old-placeholder')],
		ch2: [cg('paused-draw')],
	})
	const target = open(worker)
	worker.script('draw:old-placeholder', {
		status: 'placeholder',
		issue: 'Historic failure',
	})
	worker.script('draw:paused-draw', {
		status: 'unsupported',
		issue: 'Unsupported',
	})
	target.start(workId, ['ch1', 'ch2'])
	await throughConfirmations(target)
	await target.idle()
	expect(snapshot().status).toBe('stopped')
	project.database
		.prepare(
			"UPDATE run SET meta = json_set('{}', '$.errorKind', 'reasoning_limit') WHERE kind = 'image' AND ref = 'old-placeholder'",
		)
		.run()

	target.continue(workId)
	await target.idle()

	expect(worker.count('draw:old-placeholder')).toBe(2)
	expect(worker.count('draw:paused-draw')).toBe(2)
	expect(snapshot().chapters).toEqual([
		{ chapterId: 'ch1', status: 'published', priority: true },
		{ chapterId: 'ch2', status: 'published', priority: false },
	])
})

test('Continue redraws the inherited-variant cascade once the base placeholder qualifies for repair', async () => {
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'yard/night', kind: 'variant', baseAssetId: 'yard/day' },
			{ assetId: 'yard/day', kind: 'location' },
		],
	})
	const target = open(worker, 4)
	worker.script(
		'draw:yard/day',
		new ProductionTaskError('final', 'generate failed'),
	)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({
		status: 'published',
		issue: { kind: 'placeholder', count: 2 },
	})
	expect(worker.count('placeholder:yard/night')).toBe(1)
	// With a repairable structured kind on the base run, continue requeues
	// the base; the inherited variant redraws after it.
	project.database
		.prepare(
			`UPDATE run SET meta = json_set(meta, '$.errorKind', 'reasoning_limit')
			WHERE kind = 'image' AND ref = 'yard/day'`,
		)
		.run()

	const before = worker.calls.length
	target.continue(workId)
	await target.idle()

	expect(worker.calls.slice(before)).toEqual([
		'draw:yard/day',
		'draw:yard/night',
	])
	expect(snapshot().chapters[0]).toEqual({
		chapterId: 'ch1',
		status: 'published',
		priority: true,
	})
})

test('Continue repairs a framing-exhausted placeholder through the structured error kind', async () => {
	const spriteFrameIssue = '立绘主体缺失，或头部、侧面超出画布。'
	// The draw fails; the production placeholder install reports the framing
	// issue. Both the run meta kind and the run/task error type must come out
	// of the real runImage write path.
	const worker = new ScriptedWorker({ ch1: [cg('framed-cg')] })
	const original = worker.placeholder.bind(worker)
	vi.spyOn(worker, 'placeholder').mockImplementation(
		async (job, issue, signal) => {
			if (issue !== '基准图没画成，差分改用占位图')
				return { status: 'placeholder', issue: spriteFrameIssue } as const
			return original(job, issue, signal)
		},
	)
	const target = open(worker)
	worker.script(
		'draw:framed-cg',
		new ProductionTaskError('final', 'generate failed'),
	)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({
		status: 'published',
		issue: { kind: 'placeholder', count: 1 },
	})
	// The write path persisted a consistent framing outcome: structured kind,
	// run error type and task error type agree.
	const written = project.database
		.prepare(
			`SELECT r.error_type AS runType, json_extract(r.meta, '$.errorKind') AS kind
			FROM run r WHERE r.kind = 'image' AND r.ref = 'framed-cg'`,
		)
		.get() as { runType: string; kind: string }
	expect(written).toEqual({
		runType: 'portrait_framing',
		kind: 'portrait_framing',
	})
	expect(
		project.database
			.prepare(
				"SELECT error_type AS t FROM task WHERE kind = 'image' AND ref_id = 'framed-cg'",
			)
			.get(),
	).toEqual({ t: 'portrait_framing' })

	const before = worker.calls.length
	target.continue(workId)
	await target.idle()

	expect(worker.calls.slice(before)).toEqual(['draw:framed-cg'])
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('a placeholder run without structured meta is left in place', async () => {
	const worker = new ScriptedWorker({ ch1: [cg('ancient-cg')] })
	const target = open(worker)
	worker.script('draw:ancient-cg', {
		status: 'placeholder',
		issue: '老数据',
	})
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({
		status: 'published',
		issue: { kind: 'placeholder', count: 1 },
	})
	// Rows written before the structured-kind migration have no meta kind;
	// they are not repaired and their issue collapses to unknown.
	project.database
		.prepare(
			"UPDATE run SET meta = '{}' WHERE kind = 'image' AND ref = 'ancient-cg'",
		)
		.run()

	const before = worker.calls.length
	target.continue(workId)
	await target.idle()

	expect(worker.calls.slice(before)).toEqual([])
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('a single-chapter work still stops at the first-chapter confirmation', async () => {
	const target = open(new ScriptedWorker())
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().phase).toBe('confirm-first')
	expect(target.continue(workId).phase).toBe('done')
})

test('a budget refusal pauses the queue explicitly and retains the image for continuation', async () => {
	const worker = new ScriptedWorker({ ch1: [cg('cg-budget')] })
	const refused = new SpendBudgetError('超出工程预算')
	const draw = vi.spyOn(worker, 'draw').mockRejectedValueOnce(refused)
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()

	const entry = readQueueWork(project.database, {
		title: series.title,
		link: { workId, volumeId: ref.volumeId, seriesId: series.seriesId },
		projectDir: root,
	})
	expect(entry).toMatchObject({ status: 'paused', reason: 'budget_paused' })
	expect(
		compile(productionQueueSchema).check({
			active: null,
			queued: [],
			inactive: [entry],
		}),
	).toBe(true)
	expect(snapshot().chapters[0]).toMatchObject({
		issue: { kind: 'budget_paused', detail: refused.message },
	})
	expect(worker.count('placeholder:cg-budget')).toBe(0)
	target.continue(workId)
	await target.idle()
	expect(draw).toHaveBeenCalledTimes(2)
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('restaging restores the audit continuation for a retained budget-paused image', async () => {
	const retained = cg('cg-retained')
	const obsolete = cg('cg-obsolete')
	const worker = new ScriptedWorker({ ch1: [retained, obsolete] })
	const draw = vi
		.spyOn(worker, 'draw')
		.mockRejectedValueOnce(new SpendBudgetError('超出工程预算'))
	const stage = vi.spyOn(worker, 'stage')
	const target = new ChapterScheduler(project.database, worker, {
		imageConcurrency: 1,
		imageBudget: () => 1,
	})
	scheduler = target
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({
		issue: {
			kind: 'budget_paused',
			detail: expect.stringContaining('超出工程预算'),
		},
	})
	expect(draw).toHaveBeenCalledTimes(1)
	stage.mockResolvedValueOnce([retained])
	target.continue(workId)
	await target.idle()
	expect(stage).toHaveBeenCalledTimes(2)
	expect(draw).toHaveBeenCalledTimes(2)
	expect(draw).toHaveBeenLastCalledWith(
		expect.objectContaining({ assetId: retained.assetId }),
		expect.objectContaining({ resumingBudget: true }),
	)
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('a refused writing request surfaces the budget pause and continues the same step', async () => {
	const worker = new ScriptedWorker()
	const refused = new SpendBudgetError(
		'超出工程预算（软停止线 1600000 tokens）',
	)
	const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(refused)
	const write = vi.spyOn(worker, 'write').mockImplementationOnce(async () => {
		await testTextConnection(configuration.models.writing, { fetch })
	})
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()

	expect(
		row<{ pause_reason: string }>('SELECT pause_reason FROM work').pause_reason,
	).toBe('budget_paused')
	expect(snapshot()).toMatchObject({
		status: 'stopped',
		chapters: [
			{
				status: 'producing',
				step: 'write',
				issue: {
					kind: 'budget_paused',
					detail: expect.stringContaining('超出工程预算'),
				},
			},
		],
	})
	expect(fetch).toHaveBeenCalledTimes(1)
	expect(worker.count('review:ch1')).toBe(0)
	target.continue(workId)
	await target.idle()
	expect(write).toHaveBeenCalledTimes(2)
	expect(snapshot()).toMatchObject({
		phase: 'confirm-first',
		chapters: [{ status: 'published' }],
	})
})

test('continuing a budget pause preserves the image moderation retry', async () => {
	// Only image tasks carry the desensitized retry (spec §4.9): a draw
	// blocked by moderation retries once desensitized; a budget pause inside
	// that retry must not lose the flag when the operator continues.
	const worker = new ScriptedWorker({ ch1: [cg('cg-x')] })
	const draw = vi
		.spyOn(worker, 'draw')
		.mockRejectedValueOnce(new ProductionTaskError('moderation', 'refused'))
		.mockRejectedValueOnce(new SpendBudgetError('超出工程预算'))
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(draw.mock.calls.map(([, ctx]) => ctx.desensitized)).toEqual([
		false,
		true,
	])
	expect(snapshot()).toMatchObject({ status: 'stopped' })

	target.continue(workId)
	await target.idle()
	expect(draw.mock.calls.map(([, ctx]) => ctx.desensitized)).toEqual([
		false,
		true,
		true,
	])
	expect(snapshot()).toMatchObject({ chapters: [{ status: 'published' }] })
})

test('crash compensation reuses the crashed attempt journal identity for the cancelled step', async () => {
	const worker = new ScriptedWorker()
	const first = open(worker)
	first.start(workId, ['ch1'])
	worker.hold('write:ch1')
	first.confirmVisual(workId)
	await vi.waitFor(() => expect(worker.calls).toContain('write:ch1'))

	// Simulate what the pipeline had written before dying: one running journal
	// row carrying the crashed write attempt's step-level workflow identity.
	// (The scripted worker never reaches the real pipelines, so the row is
	// seeded the way the kernel writes it — same insert shape as journal.ts.)
	project.database
		.prepare(
			`INSERT INTO agent_run
				(run_id, work_id, stage, scope_key, chapter_id, workflow_id,
				 prompt_id, prompt_version, role, model, api, input_hash,
				 status, started_at)
			VALUES ('jr-write-1', ?, 'write', 'write:ch1:plan', 'ch1', 'write-attempt-W',
				'prompt.test', 1, 'writer', 'faux', 'faux', 'hash',
				'running', 1000)`,
		)
		.run(workId)

	// The simulated crash: the scheduler goes away without finishing the step.
	first.dispose()
	project.close()

	project = await Project.open(root)
	const second = open(new ScriptedWorker())
	const interrupted = second
		.runLog(workId)
		.find((run) => run.status === 'interrupted')
	expect(interrupted).toBeDefined()
	const cancelled = interrupted?.steps.find((step) => step.purpose === 'write')
	expect(cancelled?.status).toBe('cancelled')
	// 补偿行用回崩溃尝试的 workflow 身份（journal 侧聚合记录的 runId）——
	// runLog 重放产生的事件卡与 journal 聚合卡 runId 相同，抽屉去重成一张。
	expect(cancelled?.stepId).toBe('write-attempt-W')
	// journal 侧记录确实以同一身份聚合：两路对齐的证据闭环。
	const records = listChapterStepRecords(project.database, {
		workId,
		chapterId: 'ch1',
	})
	expect(records.map((record) => record.runId)).toContain('write-attempt-W')
	second.dispose()
})

test('crash compensation falls back to a random step id when the crashed attempt identity is ambiguous', async () => {
	const worker = new ScriptedWorker()
	const first = open(worker)
	first.start(workId, ['ch1'])
	worker.hold('write:ch1')
	first.confirmVisual(workId)
	await vi.waitFor(() => expect(worker.calls).toContain('write:ch1'))

	// 两个不同的 workflow 身份同时 'running'：无法判断崩溃的是哪一次
	// 尝试，张冠李戴比不去重更糟——补偿行退回随机主键。
	const insert = project.database.prepare(
		`INSERT INTO agent_run
			(run_id, work_id, stage, scope_key, chapter_id, workflow_id,
			 prompt_id, prompt_version, role, model, api, input_hash,
			 status, started_at)
		VALUES (?, ?, 'write', ?, 'ch1', ?,
			'prompt.test', 1, 'writer', 'faux', 'faux', 'hash',
			'running', 1000)`,
	)
	insert.run('jr-write-a', workId, 'write:ch1:plan', 'workflow-A')
	insert.run('jr-write-b', workId, 'write:ch1:scene:0', 'workflow-B')

	first.dispose()
	project.close()

	project = await Project.open(root)
	const second = open(new ScriptedWorker())
	const cancelled = second
		.runLog(workId)
		.find((run) => run.status === 'interrupted')
		?.steps.find((step) => step.purpose === 'write')
	expect(cancelled?.status).toBe('cancelled')
	expect(cancelled?.stepId).toEqual(expect.any(String))
	expect(cancelled?.stepId).not.toBe('workflow-A')
	expect(cancelled?.stepId).not.toBe('workflow-B')
	second.dispose()
})

test('crash recovery keeps confirmed work, skips saved images and leaves a replayable run log', async () => {
	const manifests = { ch1: [cg('cg-a'), cg('cg-b')], ch2: [] }
	const worker = new ScriptedWorker(manifests)
	const first = open(worker)
	first.start(workId, ['ch1', 'ch2'])
	worker.hold('draw:cg-b')
	first.confirmVisual(workId)
	await vi.waitFor(() => expect(worker.saved.has('cg-a')).toBe(true))
	await vi.waitFor(() => expect(worker.calls).toContain('draw:cg-b'))
	first.dispose()
	project.close()

	project = await Project.open(root)
	const restarted = new ScriptedWorker(manifests)
	restarted.saved.add('cg-b')
	const second = open(restarted)
	expect(snapshot()).toMatchObject({
		phase: 'producing',
		status: 'stopped',
		chapters: [{ status: 'producing', step: 'draw' }, { status: 'waiting' }],
	})
	expect(
		row<{ status: string }>("SELECT status FROM asset WHERE asset_key = 'cg-b'")
			.status,
	).toBe('pending')

	second.continue(workId)
	await second.idle()
	expect(snapshot().phase).toBe('confirm-first')
	expect(restarted.calls).toEqual([])
	const log = second
		.runLog(workId)
		.map((run) => [
			run.kind,
			run.ref,
			run.status,
			run.steps.map((s) => `${s.purpose}:${s.status}`),
		])
	expect(log).toEqual([
		[
			'chapter',
			'ch1',
			'done',
			['write:completed', 'review:completed', 'stage:completed'],
		],
		['image', 'cg-a', 'done', ['draw:completed']],
		['image', 'cg-b', 'interrupted', ['draw:cancelled']],
		['image', 'cg-b', 'done', ['draw:completed']],
	])
	const runIds = second.runLog(workId).map((run) => run.runId)
	second.dispose()
	project.close()

	project = await Project.open(root)
	expect(
		open(new ScriptedWorker(manifests))
			.runLog(workId)
			.map((run) => run.runId),
	).toEqual(runIds)
})

test('a review-exhausted base asset waits for a manual pick before its variants draw', async () => {
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'ada/uniform', kind: 'character' },
			{
				assetId: 'ada/uniform/angry',
				kind: 'expression',
				baseAssetId: 'ada/uniform',
			},
			cg('cg-door'),
		],
	})
	worker.script('draw:ada/uniform', {
		status: 'needs_attention',
		issue: '视觉审核未通过：anchors',
		candidates: [
			{ id: '01-aaaa', path: 'candidates/attention/ada/uniform/01-aaaa.webp' },
			{ id: '02-bbbb', path: 'candidates/attention/ada/uniform/02-bbbb.webp' },
		],
	})
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()

	// The base asset settled into the manual-pick state: its variant never
	// drew (so chapter 1 cannot publish), while the independent CG in the same
	// chapter drew normally — the work is not paused for review exhaustion.
	expect(worker.calls).toContain('draw:ada/uniform')
	expect(worker.calls).not.toContain('draw:ada/uniform/angry')
	expect(worker.calls).toContain('draw:cg-door')
	expect(
		row<{ status: string }>(
			"SELECT status FROM asset WHERE asset_key = 'ada/uniform'",
		).status,
	).toBe('needs_attention')
	expect(snapshot().chapters[0]).toMatchObject({
		status: 'producing',
		issue: {
			kind: 'image_needs_pick',
			detail: '视觉审核未通过：anchors',
		},
	})

	// Picking a candidate requeues the asset; the scripted worker installs it
	// as drawn, the requeued draw short-circuits, and the dependent variant
	// draws without any manual restart.
	const picked = await target.pickAssetCandidate(
		workId,
		'ada/uniform',
		'01-aaaa',
	)
	expect(worker.calls).toContain('pick:ada/uniform:01-aaaa')
	await target.idle()
	expect(worker.calls).toContain('draw:ada/uniform/angry')
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
	expect(picked.phase).toBeDefined()
})

test.each([false, true])(
	'reopens a manual pick interrupted after candidate installation (bad digest: %s)',
	async (corrupt) => {
		const id = 'ada/uniform/neutral'
		const candidate = '01-test'
		const path = `assets/characters/${id}.webp`
		const createArt = () =>
			new ArtProduction(project, {
				main: configuration.models.main,
				fast: configuration.models.fast,
				image: { ...configuration.models.image, upscaleTier: 'anime' },
			})
		const manifest = { ch1: [{ assetId: id, kind: 'character' } as const] }
		const worker = new ScriptedWorker(manifest)
		worker.script(`draw:${id}`, {
			status: 'needs_attention',
			issue: 'review failed',
		})
		await project.write(projectFiles.assetRegistry(scope), {
			formatVersion,
			entries: [
				{ id, path, type: 'character', status: 'needs_attention', aliases: [] },
			],
		})
		await project.writeFile(
			`candidates/attention/${id}/${candidate}.webp`,
			'candidate content',
		)
		const first = open(worker)
		first.start(workId, ['ch1'])
		first.confirmVisual(workId)
		await first.idle()
		const install: typeof worker.pickAssetCandidate = async (
			_work,
			asset,
			pick,
			attempt,
		) => {
			await createArt().pickCandidate(asset, pick, attempt)
		}
		worker.pickAssetCandidate = install
		const writeFile = project.writeFile.bind(project)
		vi.spyOn(project, 'writeFile').mockImplementation(
			async (relative, value) => {
				await writeFile(relative, value)
				if (relative === projectFiles.assetRegistry(scope).path) {
					if (corrupt)
						project.database.exec(
							"UPDATE production_checkpoint SET input_revision = 'bad'",
						)
					first.dispose()
					project.close()
					throw new Error('crash after candidate installation')
				}
			},
		)
		await expect(
			first.pickAssetCandidate(workId, id, candidate),
		).rejects.toThrow('crash after candidate installation')

		project = await Project.open(root)
		await recoverProductionCheckpoints(project)
		const restarted = new ScriptedWorker(manifest)
		restarted.pickAssetCandidate = install
		vi.spyOn(restarted, 'isDrawn').mockImplementation(
			async () => (await createArt().registry()).entries[0]?.status === 'drawn',
		)
		const second = open(restarted)
		second.continue(workId)
		await second.idle()
		if (corrupt) {
			expect((await createArt().registry()).entries[0]?.status).toBe(
				'needs_attention',
			)
			await expect(project.readFile(path)).rejects.toMatchObject({
				code: 'ENOENT',
			})
			await second.pickAssetCandidate(workId, id, candidate)
			await second.idle()
		}
		expect(snapshot().chapters[0]?.status).toBe('published')
		expect(restarted.calls).not.toContain(`draw:${id}`)
		const settled = () => ({
			asset: row<{ version: number; draw_count: number }>(
				'SELECT version, draw_count FROM asset WHERE asset_key = ?',
				id,
			),
			history: row<{ count: number }>('SELECT count(*) AS count FROM history'),
		})
		const result = settled()
		expect(result.asset).toMatchObject({ version: 0, draw_count: 1 })
		second.dispose()
		project.close()
		project = await Project.open(root)
		await recoverProductionCheckpoints(project)
		const third = open(new ScriptedWorker(manifest))
		await third.idle()
		expect(settled()).toEqual(result)
	},
)

test('picking a candidate for an asset that is not waiting rejects as stale', async () => {
	const worker = new ScriptedWorker({ ch1: [cg('cg-door')] })
	const target = open(worker)
	target.start(workId, ['ch1'])
	await throughConfirmations(target)
	await target.idle()
	await expect(
		target.pickAssetCandidate(workId, 'cg-door', '01-aaaa'),
	).rejects.toMatchObject({ code: 'stale_revision' })
})

test('a soft write-step issue survives publishing as the flagged chapter issue', async () => {
	const worker = new ScriptedWorker()
	const write = worker.write.bind(worker)
	vi.spyOn(worker, 'write').mockImplementation(async (context) => {
		const result = await write(context)
		context.recordStepIssue?.('写作未完全通过校验，剧本可能需要人工处理。')
		return result
	})
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(snapshot()).toMatchObject({
		phase: 'confirm-first',
		chapters: [
			{
				chapterId: 'ch1',
				status: 'published',
				issue: {
					kind: 'unknown',
					detail: expect.stringContaining('写作未完全通过校验'),
				},
			},
		],
	})
	expect(
		row<{ flagged: number }>(
			"SELECT flagged FROM chapter WHERE chapter_id = 'ch1'",
		).flagged,
	).toBe(1)
})

test('hot-reloading imageConcurrency from 1 to 2 keeps an in-flight base weight at 1 and dispatches a queued variant', async () => {
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'hero/base', kind: 'character' },
			cg('cg-first'),
			{ assetId: 'hero/happy', kind: 'expression', baseAssetId: 'hero/base' },
		],
	})
	worker.saved.add('hero/base')
	const drawCounts = new Map<string, number | undefined>()
	const originalDraw = worker.draw.bind(worker)
	vi.spyOn(worker, 'draw').mockImplementation((job, context) => {
		drawCounts.set(job.assetId, context.candidateCount)
		return originalDraw(job, context)
	})
	const isDrawnGate = Promise.withResolvers<void>()
	const originalIsDrawn = worker.isDrawn.bind(worker)
	vi.spyOn(worker, 'isDrawn').mockImplementation(async (id, job) => {
		if (job.assetId === 'cg-first') await isDrawnGate.promise
		return originalIsDrawn(id, job)
	})
	worker.hold('draw:cg-first')
	worker.hold('draw:hero/happy')
	const target = open(worker, 1)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await expect
		.poll(
			() =>
				row<{ status: string }>(
					"SELECT status FROM task WHERE ref_id = 'cg-first'",
				)?.status,
		)
		.toBe('running')
	expect(worker.calls).not.toContain('draw:hero/happy')

	// Raise concurrency before cg-first reaches worker.draw: cg-first must
	// still receive candidateCount=1 matching its reserved slot weight while
	// hero/happy launches into the second slot.
	target.setImageConcurrency(2)
	await expect.poll(() => worker.calls).toContain('draw:hero/happy')
	isDrawnGate.resolve()
	await expect.poll(() => worker.calls).toContain('draw:cg-first')
	expect(worker.maxDrawing).toBe(2)
	expect(drawCounts.get('cg-first')).toBe(1)
	expect(drawCounts.get('hero/happy')).toBe(1)

	worker.release('draw:cg-first')
	worker.release('draw:hero/happy')
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('hot-reloading imageConcurrency from 1 to 3 keeps an in-flight base weight at 1 and dispatches a queued base', async () => {
	const worker = new ScriptedWorker({
		ch1: [cg('cg-first'), cg('cg-second')],
	})
	worker.hold('draw:cg-first')
	worker.hold('draw:cg-second')
	const target = open(worker, 1)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await expect.poll(() => worker.calls).toContain('draw:cg-first')
	expect(worker.calls).not.toContain('draw:cg-second')

	target.setImageConcurrency(3)
	await expect.poll(() => worker.calls).toContain('draw:cg-second')
	expect(worker.maxDrawing).toBe(2)

	worker.release('draw:cg-first')
	worker.release('draw:cg-second')
	await target.idle()
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('hot-reloading imageConcurrency down from 4 to 1 keeps an in-flight base weight at 2', async () => {
	const worker = new ScriptedWorker({
		ch1: [
			{ assetId: 'hero/base', kind: 'character' },
			cg('cg-first'),
			cg('cg-second'),
			{ assetId: 'hero/happy', kind: 'expression', baseAssetId: 'hero/base' },
		],
	})
	worker.saved.add('hero/base')
	worker.hold('draw:cg-first')
	worker.hold('draw:cg-second')
	const target = open(worker, 4)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await expect.poll(() => worker.calls).toContain('draw:cg-first')
	await expect.poll(() => worker.calls).toContain('draw:cg-second')
	expect(worker.calls).not.toContain('draw:hero/happy')

	target.setImageConcurrency(1)
	worker.release('draw:cg-second')
	await expect.poll(() => worker.drawing).toBe(1)
	// cg-first started at concurrency 4 with weight 2, so slots = 1 - 2 = -1:
	// hero/happy (weight 1) must wait until cg-first finishes.
	expect(worker.calls).not.toContain('draw:hero/happy')

	worker.release('draw:cg-first')
	await target.idle()
	expect(worker.calls).toContain('draw:hero/happy')
	expect(snapshot().chapters[0]).toMatchObject({ status: 'published' })
})

test('a chapter task whose error escapes the runner ends failed with the reason instead of staying running', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	await throughConfirmations(target)
	await target.idle()
	// The escape must happen past the confirm-first gate: the first pass
	// produces normally, then a redo re-runs the chapter. A worker bug —
	// stage resolves with null instead of the manifest — crashes the
	// settlement outside the attempt envelope, and the error reaches the
	// pump boundary.
	target.redoChapter(workId, 'ch1')
	vi.spyOn(worker, 'stage').mockResolvedValueOnce(
		null as unknown as ImageQueueItem[],
	)
	const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
	await target.idle()

	expect(
		row<{ status: string; error_type: string }>(
			"SELECT status, error_type FROM task WHERE kind = 'chapter' AND ref_id = 'ch1'",
		),
	).toMatchObject({ status: 'needs_attention', error_type: 'final' })
	expect(snapshot()).toMatchObject({
		status: 'stopped',
		blockedChapterId: 'ch1',
	})
	expect(snapshot().chapters[0]).toMatchObject({
		issue: {
			kind: 'unknown',
			detail: expect.stringContaining('not iterable'),
		},
	})
	expect(target.runLog(workId)).toContainEqual(
		expect.objectContaining({ ref: 'ch1', status: 'needs_attention' }),
	)
	// The pump keeps its semantics: the failure pauses the work exactly as a
	// runner-settled chapter failure does, and a retry re-runs the chapter.
	expect(
		row<{ pause_reason: string }>('SELECT pause_reason FROM work').pause_reason,
	).toBe('chapter_failed')
	expect(logged).toHaveBeenCalledWith(
		'Scheduler task body escaped with an error',
		expect.objectContaining({ taskId: expect.any(String), kind: 'chapter' }),
	)
	logged.mockRestore()

	target.retryChapter(workId, 'ch1')
	await target.idle()
	expect(snapshot().chapters[0]?.status).toBe('published')
})

test('an image task whose error escapes the runner ends failed instead of staying running', async () => {
	// cg-escape belongs to ch2 so the escape happens past the confirm-first
	// gate: ch1 produces cleanly, and ch2 only stages after continue.
	const worker = new ScriptedWorker({ ch2: [cg('cg-escape')] })
	const target = open(worker)
	// The draw fails inside the attempt envelope; the placeholder fallback
	// then throws a non-Error, which runImage rethrows past its own
	// handling into the pump boundary.
	worker.script(
		'draw:cg-escape',
		new ProductionTaskError('final', 'draw broke'),
	)
	vi.spyOn(worker, 'placeholder').mockRejectedValueOnce('weird non-error throw')
	vi.spyOn(console, 'error').mockImplementation(() => {})
	target.start(workId, ['ch1', 'ch2'])
	await throughConfirmations(target)
	await target.idle()

	expect(
		row<{ status: string }>(
			"SELECT status FROM task WHERE kind = 'image' AND ref_id = 'cg-escape'",
		)?.status,
	).toBe('needs_attention')
	expect(
		row<{ status: string }>(
			"SELECT status FROM asset WHERE asset_key = 'cg-escape'",
		)?.status,
	).toBe('failed')
	expect(target.runLog(workId)).toContainEqual(
		expect.objectContaining({
			ref: 'cg-escape',
			status: 'needs_attention',
			errorMessage: 'weird non-error throw',
		}),
	)
	expect(
		row<{ pause_reason: string }>('SELECT pause_reason FROM work').pause_reason,
	).toBe('chapter_failed')
})
