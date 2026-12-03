import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	type ProductionSnapshot,
	preparationSnapshotSchema,
} from '../../packages/creator/src/contract/production'
import { Project } from '../../packages/creator/src/project'
import {
	createPreparationProgress,
	workSpend,
} from '../../packages/creator/src/project/production/progress'
import {
	crashInterruptedPreparations,
	persistPreparationStages,
	preparationSnapshot,
	readPreparationState,
	writePreparationState,
} from '../../packages/creator/src/project/production/state'
import { ref, seed } from '../fixtures/project-schema/seed'

const validate = compile(preparationSnapshotSchema)

test('stage counters reach their totals across the four preparation stages', () => {
	const progress = createPreparationProgress()
	// Preview: deterministic total known upfront, one unit per chapter.
	progress.begin('preview', 3)
	progress.current('preview', '第一章')
	progress.advance('preview')
	progress.advance('preview')
	progress.advance('preview')
	progress.finish('preview')
	// Synthesis: total unknowable ahead — tracks settled units, then seals.
	progress.begin('synthesis', 0)
	for (const step of ['disambiguate', 'importance', 'cards', 'arcs'])
		progress.current('synthesis', step)
	for (let i = 0; i < 12; i++) progress.advance('synthesis')
	progress.advance('synthesis', { failed: true })
	progress.finish('synthesis')
	// Screening + candidates as the visual phase.
	progress.begin('screening', 2)
	progress.advance('screening')
	progress.advance('screening', { failed: true })
	progress.finish('screening')
	progress.begin('candidates', 5)
	for (let i = 0; i < 5; i++) progress.advance('candidates')
	progress.finish('candidates')

	const stages = progress.stages()
	expect(stages.map((stage) => stage.id)).toEqual([
		'preview',
		'synthesis',
		'screening',
		'candidates',
	])
	for (const stage of stages) {
		expect(stage.status).toBe('done')
		expect(stage.done).toBe(stage.total)
		expect(stage.done).toBeGreaterThan(0)
	}
	const preview = stages[0]
	expect(preview.done).toBe(3)
	expect(preview.startedAt).toBeTypeOf('number')
	expect(preview.endedAt).toBeTypeOf('number')
	// The failure counts survive completion — fewer candidates is visible.
	expect(stages[1].failures).toBe(1)
	expect(stages[2].failures).toBe(1)
	expect(stages[3].failures).toBe(0)
	// Aggregate feeds the queue entry summary.
	expect(progress.aggregate()).toEqual({ done: 23, total: 23 })
})

test('a failing stage surfaces instead of pretending completion', () => {
	const progress = createPreparationProgress()
	progress.begin('preview', 9)
	progress.advance('preview')
	progress.failStage('preview')
	const [preview] = progress.stages()
	expect(preview.status).toBe('failed')
	expect(preview.done).toBe(1)
	expect(preview.total).toBe(9)
	expect(progress.activeStage()).toBeUndefined()
})

test('counter mutations notify subscribers for live snapshot emission', () => {
	const progress = createPreparationProgress()
	let emissions = 0
	const unsubscribe = progress.subscribe(() => {
		emissions += 1
	})
	progress.begin('preview', 2)
	progress.advance('preview')
	progress.finish('preview')
	expect(emissions).toBe(3)
	unsubscribe()
	progress.begin('synthesis', 0)
	expect(emissions).toBe(3)
})

describe('persisted preparation state and snapshot assembly', () => {
	let directory: string
	let project: Project

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'novelive-preparation-'))
		const root = join(directory, 'project')
		await seed(root)
		project = await Project.open(root)
	})
	afterEach(async () => {
		project.close()
		await rm(directory, { recursive: true, force: true })
	})

	test('state transitions persist and rebuild the snapshot field', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		writePreparationState(project, ref.workId, {
			status: 'failed',
			failedStage: 'synthesis',
			error: { code: 'provider_error', message: '上游模型拒绝服务' },
		})
		const persisted = readPreparationState(project, ref.workId)
		expect(persisted).toMatchObject({
			status: 'failed',
			failedStage: 'synthesis',
			error: { code: 'provider_error', message: '上游模型拒绝服务' },
		})
		const progress = createPreparationProgress()
		progress.begin('preview', 1)
		progress.advance('preview')
		const snapshot = preparationSnapshot(project, ref.workId, () =>
			progress.stages(),
		)
		expect(snapshot).toBeDefined()
		expect(validate.check(snapshot)).toBe(true)
		expect(snapshot).toMatchObject({
			status: 'failed',
			failedStage: 'synthesis',
			error: { code: 'provider_error' },
		})
		expect(snapshot?.stages[0]).toMatchObject({
			id: 'preview',
			done: 1,
			total: 1,
		})
		// Spend fields are real zeros from the empty usage table.
		expect(snapshot?.stages[0].spend).toEqual({
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		})
	})

	test('blocked state carries the deep-link target', () => {
		writePreparationState(project, ref.workId, {
			status: 'blocked',
			blocked: {
				kind: 'visual-owner',
				workId: 'owner-work',
				volumeId: ref.volumeId,
				label: '第一卷',
			},
		})
		const snapshot = preparationSnapshot(project, ref.workId, undefined)
		expect(validate.check(snapshot)).toBe(true)
		expect(snapshot?.blocked).toEqual({
			kind: 'visual-owner',
			workId: 'owner-work',
			volumeId: ref.volumeId,
			label: '第一卷',
		})
	})

	test('crash recovery flips running rows to stopped/crashed', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		writePreparationState(project, 'other-work', { status: 'done' })
		const crashed = crashInterruptedPreparations(project)
		expect(crashed).toEqual([ref.workId])
		expect(readPreparationState(project, ref.workId)).toMatchObject({
			status: 'stopped',
			stopReason: 'crashed',
		})
		expect(readPreparationState(project, 'other-work')?.status).toBe('done')
	})

	test('idle works carry no preparation field at all', () => {
		expect(preparationSnapshot(project, ref.workId, undefined)).toBeUndefined()
		writePreparationState(project, ref.workId, { status: 'idle' })
		expect(preparationSnapshot(project, ref.workId, undefined)).toBeUndefined()
	})

	test('persisted stage detail survives as the snapshot fallback after the live reporter is gone', () => {
		// A preparation fails mid-synthesis: the live reporter's counters are
		// mirrored into the row, then the process restarts — no live reporter
		// exists anymore, and the snapshot must still show how far it got.
		writePreparationState(project, ref.workId, { status: 'running' })
		const progress = createPreparationProgress()
		progress.begin('preview', 3)
		for (let i = 0; i < 3; i++) progress.advance('preview')
		progress.finish('preview')
		progress.begin('synthesis', 0)
		for (let i = 0; i < 4; i++) progress.advance('synthesis')
		progress.advance('synthesis', { failed: true })
		persistPreparationStages(project, ref.workId, progress.stages())
		writePreparationState(project, ref.workId, {
			status: 'failed',
			failedStage: 'synthesis',
			error: { code: 'provider_error', message: '上游模型拒绝服务' },
		})
		// No liveStages: the restart case.
		const snapshot = preparationSnapshot(project, ref.workId, undefined)
		expect(validate.check(snapshot)).toBe(true)
		const byId = new Map(snapshot?.stages.map((stage) => [stage.id, stage]))
		expect(byId.get('preview')).toMatchObject({
			status: 'done',
			done: 3,
			total: 3,
		})
		expect(byId.get('synthesis')).toMatchObject({
			status: 'running',
			done: 5,
			failures: 1,
		})
		// Window bounds survive — spend can be summed for the persisted window.
		expect(byId.get('preview')?.startedAt).toBeTypeOf('number')
		expect(byId.get('preview')?.endedAt).toBeTypeOf('number')
		expect(snapshot?.stages.some((stage) => 'currentLabel' in stage)).toBe(
			false,
		)
	})

	test('live stages win over the persisted mirror while preparation runs', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		const stale = createPreparationProgress()
		stale.begin('preview', 9)
		persistPreparationStages(project, ref.workId, stale.stages())
		const live = createPreparationProgress()
		live.begin('preview', 9)
		for (let i = 0; i < 7; i++) live.advance('preview')
		const snapshot = preparationSnapshot(project, ref.workId, () =>
			live.stages(),
		)
		expect(snapshot?.stages[0]?.done).toBe(7)
	})

	test('spend windows are half-open: a row on the shared boundary counts once', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		const boundary = 1_000_000
		// Screening and candidates share purpose 'draw'; the row landing exactly
		// on the shared millisecond belongs to candidates (the later stage),
		// never to both.
		project.database
			.prepare(
				`INSERT INTO usage
				(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output)
				VALUES ('ub', ?, ?, 'main', 'draw', 'm', 50, 20)`,
			)
			.run(ref.workId, boundary)
		const stages = [
			{
				id: 'screening' as const,
				status: 'done' as const,
				done: 1,
				total: 1,
				failures: 0,
				startedAt: boundary - 100,
				endedAt: boundary,
				spend: {
					inputTokens: 0,
					outputTokens: 0,
					images: 0,
					referenceCostUsd: null,
				},
			},
			{
				id: 'candidates' as const,
				status: 'running' as const,
				done: 0,
				total: 1,
				failures: 0,
				startedAt: boundary,
				spend: {
					inputTokens: 0,
					outputTokens: 0,
					images: 0,
					referenceCostUsd: null,
				},
			},
		]
		const snapshot = preparationSnapshot(project, ref.workId, () => stages)
		const byId = new Map(snapshot?.stages.map((stage) => [stage.id, stage]))
		// Text rows inside the candidates window count toward candidates (the
		// paint review/moderation/rewrite passes); screening sees nothing.
		expect(byId.get('screening')?.spend.inputTokens).toBe(0)
		expect(byId.get('candidates')?.spend.inputTokens).toBe(50)
		expect(byId.get('candidates')?.spend.outputTokens).toBe(20)
	})

	test('work spend sums every usage row of the work without windows', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		// Rows across purposes and times: preparation preview, synthesis, draw,
		// and chapter production write/review — the total never windows away.
		project.database
			.prepare(
				`INSERT INTO usage
				(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output, image_count)
				VALUES
				('w1', ?, 10, 'main', 'preview', 'm', 100, 40, NULL),
				('w2', ?, 20, 'main', 'synthesize', 'm', 200, 80, NULL),
				('w3', ?, 30, 'image', 'draw', 'm', NULL, NULL, 5),
				('w4', ?, 40, 'writing', 'write', 'm', 1000, 500, NULL),
				('w5', ?, 50, 'writing', 'review', 'm', 300, 100, NULL)`,
			)
			.run(ref.workId, ref.workId, ref.workId, ref.workId, ref.workId)
		const total = workSpend(project, ref.workId)
		expect(total.inputTokens).toBe(1600)
		expect(total.outputTokens).toBe(720)
		expect(total.images).toBe(5)
		// Nothing priced: the reference cost is honestly null, not zero.
		expect(total.referenceCostUsd).toBeNull()
	})

	test('spend is summed out of the usage table per stage purpose and window', () => {
		writePreparationState(project, ref.workId, { status: 'running' })
		const progress = createPreparationProgress()
		for (const id of [
			'preview',
			'synthesis',
			'screening',
			'candidates',
		] as const)
			progress.begin(id, 1)
		// Usage rows land inside the stages' time windows; the stray 'draw'
		// row from before preparation started must not count.
		const now = Date.now()
		project.database
			.prepare(
				`INSERT INTO usage
				(usage_id, work_id, at, slot, purpose, model, usage_input, usage_output)
				VALUES ('u1', ?, ?, 'main', 'preview', 'm', 100, 40),
				       ('u2', ?, ?, 'main', 'synthesize', 'm', 200, 80)`,
			)
			.run(ref.workId, now, ref.workId, now)
		project.database
			.prepare(
				`INSERT INTO usage
				(usage_id, work_id, at, slot, purpose, model, image_count)
				VALUES ('u4', ?, ?, 'image', 'draw', 'm', 3),
				       ('u5', ?, 1, 'image', 'draw', 'm', 7)`,
			)
			.run(ref.workId, now, ref.workId)
		const snapshot = preparationSnapshot(project, ref.workId, () =>
			progress.stages(),
		)
		const byId = new Map(snapshot?.stages.map((stage) => [stage.id, stage]))
		expect(byId.get('preview')?.spend.inputTokens).toBe(100)
		expect(byId.get('preview')?.spend.outputTokens).toBe(40)
		expect(byId.get('synthesis')?.spend.inputTokens).toBe(200)
		expect(byId.get('screening')?.spend.inputTokens).toBe(0)
		// The pre-preparation draw row (7 images, at=1) is outside the window.
		expect(byId.get('candidates')?.spend.images).toBe(3)
		expect(validate.check(snapshot)).toBe(true)
	})
})

describe('snapshot chapters fallback before chapter rows exist (D5)', () => {
	let directory: string

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'novelive-d5-'))
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	test('production.get lists every imported chapter as waiting before chapter rows exist', async () => {
		const { mkdir, writeFile } = await import('node:fs/promises')
		const { createCreatorRuntime } = await import(
			'../../packages/creator/src/runtime'
		)
		const { model } = await import('../fixtures/cassettes/m2-chat/fixture')
		const { createTestCipher } = await import('../fixtures/test-cipher')
		const projectDir = join(directory, 'project')
		await seed(projectDir)
		const dataDir = join(directory, 'data')
		await mkdir(join(dataDir, 'projects'), { recursive: true })
		await writeFile(join(dataDir, 'projects', ref.workId), projectDir)
		const runtime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher: createTestCipher(),
			keychainAvailable: true,
			onEvent: () => {},
		})
		try {
			await runtime.config.update({
				models: { main: { ...model, inheritFast: false } },
			})
			// Offline: no model call can succeed, but the session is admitted
			// before preparation finishes — the snapshot is the command result.
			const snapshot = (await runtime.registry.run(
				'production.get',
				{ workId: ref.workId },
				new AbortController().signal,
			)) as ProductionSnapshot
			// No chapter rows exist (preparation never got near queue.start),
			// yet the chapter list is the work's full imported chapterIds.
			expect(snapshot.chapters.length).toBeGreaterThan(0)
			expect(snapshot.chapters.map((chapter) => chapter.chapterId)).toEqual([
				'ch1',
			])
			for (const chapter of snapshot.chapters)
				expect(chapter.status).toBe('waiting')
		} finally {
			await runtime.shutdown()
		}
	})
})
