import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { productionSnapshotSchema } from '../../packages/creator/src/contract/production'
import { productionQueueSchema } from '../../packages/creator/src/contract/queue'
import { Project } from '../../packages/creator/src/project'
import { writePreparationState } from '../../packages/creator/src/project/production/state'
import {
	ChapterScheduler,
	ProductionTaskError,
} from '../../packages/creator/src/scheduler/chapter'
import {
	readQueueWork,
	WorkQueue,
} from '../../packages/creator/src/scheduler/work-queue'
import { ref, series } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'

const workId = ref.workId
const link = {
	workId,
	volumeId: ref.volumeId,
	seriesId: series.seriesId,
}
const validateQueue = compile(productionQueueSchema)
const validateSnapshot = compile(productionSnapshotSchema)

let directory: string
let root: string
let project: Project
const schedulers: ChapterScheduler[] = []

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-queue-'))
	root = join(directory, 'project')
	project = await Project.create(root, series)
	project.tasks.registerWork({ workId, title: series.title })
})
afterEach(async () => {
	for (const scheduler of schedulers.splice(0)) scheduler.dispose()
	project.close()
	await rm(directory, { recursive: true, force: true })
})

function open(worker: ScriptedWorker) {
	const scheduler = new ChapterScheduler(project.database, worker)
	schedulers.push(scheduler)
	return scheduler
}

function queueWork(title = series.title) {
	return { title, link, projectDir: root }
}

test('a work in preparation appears in the queue as preparing with its stage summary', () => {
	// No chapter rows exist yet: the work is burning preview/synthesis calls.
	const entry = readQueueWork(project.database, queueWork(), {
		status: 'running',
		activeStage: { id: 'preview', done: 3, total: 9 },
		done: 3,
		total: 9,
	})
	expect(entry).toMatchObject({
		status: 'preparing',
		preparation: {
			status: 'running',
			activeStage: { id: 'preview', done: 3, total: 9 },
			done: 3,
			total: 9,
		},
	})
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
	// Without the preparation feed the work stays invisible — the queue must
	// never guess preparing state for a row it knows nothing about.
	expect(readQueueWork(project.database, queueWork())).toBeNull()
	// Stopped/failed/blocked preparation stays visible too.
	for (const status of ['stopped', 'failed', 'blocked'] as const) {
		const stalled = readQueueWork(project.database, queueWork(), {
			status,
			done: 3,
			total: 9,
		})
		expect(stalled).toMatchObject({
			status: 'preparing',
			preparation: { status },
		})
		expect(
			validateQueue.check({ active: null, queued: [], inactive: [stalled] }),
		).toBe(true)
	}
})

test('once chapter rows exist the queue entry reports the real work status, not preparing', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	const entry = readQueueWork(project.database, queueWork(), {
		status: 'running',
		done: 4,
		total: 4,
	})
	// Chapters exist now — even if the caller still passes stale preparation
	// detail, the work is a production work (here parked at the visual
	// confirmation gate), never a preparing one.
	expect(entry?.status).not.toBe('preparing')
	expect(entry?.status).toBe('awaiting_confirm')
	expect(
		validateQueue.check({
			active: null,
			queued: [],
			inactive: [entry],
		}),
	).toBe(true)
})

test('startup recovery lists a crashed preparation as preparing/stopped from the persisted row', () => {
	// No live session exists at startup; the queue must reconstruct the
	// entry from the persisted state machine alone (D1/D4).
	writePreparationState(project, workId, {
		status: 'stopped',
		stopReason: 'crashed',
	})
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({
		status: 'preparing',
		preparation: { status: 'stopped', done: 0, total: 0 },
	})
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
	// A row still marked running after a crash cannot be burning anything —
	// the app died; the queue reports it stopped rather than lying.
	writePreparationState(project, workId, { status: 'running' })
	expect(readQueueWork(project.database, queueWork())).toMatchObject({
		status: 'preparing',
		preparation: { status: 'stopped' },
	})
	// A done preparation with no chapter rows is the visual-workbench parking
	// truth: preparation finished but the creator has not finalized the visual
	// cards, so production never started. The queue must still show the work
	// honestly — vanishing it would hide exactly the creator action (定稿)
	// there is to take. It surfaces as preparing/done, occupying no slot.
	writePreparationState(project, workId, { status: 'done' })
	expect(readQueueWork(project.database, queueWork())).toMatchObject({
		status: 'preparing',
		preparation: { status: 'done' },
	})
})

test('a crash-paused work keeps its crash reason over a terminal preparation state', () => {
	// The seeded crash-pause case (M4 e2e): the work row is paused/crashed and
	// never got chapters. A failed or blocked preparation behind it is
	// transient detail — the creator must still continue the crash, so the row
	// keeps the honest crash reason instead of flipping to 准备失败/准备被挡住.
	project.database
		.prepare(
			"UPDATE work SET status = 'paused', pause_reason = 'crashed' WHERE work_id = ?",
		)
		.run(workId)
	writePreparationState(project, workId, {
		status: 'failed',
		failedStage: 'preview',
		error: { code: 'invalid_config', message: 'no model' },
	})
	expect(readQueueWork(project.database, queueWork())).toMatchObject({
		status: 'paused',
		reason: 'crashed',
	})
	// Even while a fresh retry's preparation detail is fed in a terminal
	// state, the crash reason still wins — until preparation genuinely runs.
	expect(
		readQueueWork(project.database, queueWork(), {
			status: 'blocked',
			done: 0,
			total: 0,
		}),
	).toMatchObject({ status: 'paused', reason: 'crashed' })
	// A genuinely running preparation is the live truth and overlays the
	// crash pause as 准备中.
	expect(
		readQueueWork(project.database, queueWork(), {
			status: 'running',
			activeStage: { id: 'preview', done: 1, total: 3 },
			done: 1,
			total: 3,
		}),
	).toMatchObject({
		status: 'preparing',
		preparation: { status: 'running' },
	})
})

test('the live session feed wins over the persisted row while preparation runs', () => {
	writePreparationState(project, workId, { status: 'running' })
	const entry = readQueueWork(project.database, queueWork(), {
		status: 'running',
		activeStage: { id: 'synthesis', done: 2, total: 6 },
		done: 11,
		total: 48,
	})
	expect(entry).toMatchObject({
		status: 'preparing',
		preparation: {
			status: 'running',
			activeStage: { id: 'synthesis', done: 2, total: 6 },
			done: 11,
			total: 48,
		},
	})
})

test('WorkQueue move persists positions that survive a reopen', () => {
	const second = '2b4833c0-f854-4ca4-aec8-eea2752f030b'
	project.tasks.registerWork({ workId: second, title: '第二卷' })
	const participant = (id: string, title: string) => ({
		read: () =>
			({
				title,
				link: { ...link, workId: id },
				projectDir: root,
				status: 'queued' as const,
			}) as const,
		busy: () => false,
		wake: () => {},
		position: () =>
			(
				project.database
					.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
					.get(id) as { pos: number } | undefined
			)?.pos,
		move: (position: number) => {
			project.database
				.prepare('UPDATE work SET queue_pos = ? WHERE work_id = ?')
				.run(position, id)
		},
	})
	const arrange = () => {
		const queue = new WorkQueue(() => {})
		queue.attach(workId, participant(workId, series.title))
		queue.attach(second, participant(second, '第二卷'))
		return queue
	}
	let queue = arrange()
	expect(queue.snapshot().queued.map((entry) => entry.link.workId)).toEqual([
		workId,
		second,
	])
	// The creator moves the second work above the first.
	queue.move(second, -1)
	expect(queue.snapshot().queued.map((entry) => entry.link.workId)).toEqual([
		second,
		workId,
	])
	// Reopen: a fresh in-memory queue over the same database must keep the
	// creator's arrangement instead of reverting to registration order.
	queue = arrange()
	expect(queue.snapshot().queued.map((entry) => entry.link.workId)).toEqual([
		second,
		workId,
	])
})

test('unprioritize clears the priority badge and re-prioritizing still works', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2', 'ch3'])
	expect(
		target.prioritizeChapter(workId, 'ch3').chapters.map((c) => c.priority),
	).toEqual([true, false, true])
	expect(
		target.unprioritizeChapter(workId, 'ch3').chapters.map((c) => c.priority),
	).toEqual([true, false, false])
	const value = target.unprioritizeChapter(workId, 'ch1')
	expect(value.chapters.map((c) => c.priority)).toEqual([false, false, false])
	expect(validateSnapshot.validate(value).ok).toBe(true)
	// Un-prioritizing an unknown chapter is a creator-visible failure.
	expect(() => target.unprioritizeChapter(workId, 'ch-unknown')).toThrowError(
		expect.objectContaining({ code: 'not_found' }),
	)
	// The toggle is not one-way.
	expect(
		target.prioritizeChapter(workId, 'ch2').chapters.map((c) => c.priority),
	).toEqual([false, true, false])
})

test('redoChapter rejects a running chapter and an unknown chapter', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	worker.hold('write:ch1')
	target.confirmVisual(workId)
	await vi.waitFor(() => expect(worker.calls).toContain('write:ch1'))
	// Running: redo must refuse rather than corrupt the in-flight run.
	expect(() => target.redoChapter(workId, 'ch1')).toThrowError(
		expect.objectContaining({ code: 'stale_revision' }),
	)
	expect(() => target.redoChapter(workId, 'ch-unknown')).toThrowError(
		expect.objectContaining({ code: 'not_found' }),
	)
	worker.release('write:ch1')
	await target.idle()
	// Confirm-first with the first chapter published: redoing it is the one
	// redo the confirm point allows — and it really requeues the chapter for
	// another pass instead of silently doing nothing.
	const redone = target.redoChapter(workId, 'ch1')
	expect(redone.chapters[0]?.chapterId).toBe('ch1')
	expect(redone.chapters[0]?.status).not.toBe('published')
	expect(validateSnapshot.validate(redone).ok).toBe(true)
	await target.idle()
	// The redo is real: the write step ran a second time for the chapter.
	expect(worker.count('write:ch1')).toBe(2)
})

test('redoChapter during confirm-visual is rejected for non-first chapters', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1', 'ch2'])
	// Before confirming the visual gate, no redo of any kind is allowed.
	expect(() => target.redoChapter(workId, 'ch2')).toThrowError(
		expect.objectContaining({ code: 'invalid_config' }),
	)
})

test('draw progress reports real per-image counts while the chapter awaits its images', async () => {
	const images = [
		{ assetId: 'room/day', kind: 'location' as const },
		{ assetId: 'hero/smile', kind: 'character' as const },
		{ assetId: 'cg-1', kind: 'cg' as const },
	]
	const worker = new ScriptedWorker({ ch1: images })
	const target = open(worker)
	target.start(workId, ['ch1'])
	worker.hold('draw:room/day')
	target.confirmVisual(workId)
	let snap!: ReturnType<typeof target.snapshot>
	await vi.waitFor(() => {
		snap = target.snapshot(workId)
		const chapter = snap.chapters[0]
		expect(
			chapter?.status === 'producing' &&
				chapter.step === 'draw' &&
				chapter.imagesTotal === 3,
		).toBe(true)
	})
	expect(validateSnapshot.validate(snap).ok).toBe(true)
	const chapter = snap.chapters[0]
	expect(chapter).toMatchObject({ status: 'producing', step: 'draw' })
	if (chapter?.status === 'producing') {
		expect(chapter.imagesTotal).toBe(3)
		expect(chapter.imagesDone).toBeGreaterThanOrEqual(0)
		expect(chapter.imagesDone).toBeLessThan(3)
	}
	worker.release('draw:room/day')
	await target.idle()
	const finished = target.snapshot(workId).chapters[0]
	// Once every image settled, the chapter publishes and the counters leave
	// the wire with the producing state itself.
	expect(finished).toMatchObject({ status: 'published' })
	if (finished?.status === 'published') {
		expect('imagesDone' in finished).toBe(false)
	}
})

test('image runs become draw-step chapter records through the run log dependency lookup', async () => {
	const worker = new ScriptedWorker({ ch1: [{ assetId: 'cg-a', kind: 'cg' }] })
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	const imageRuns = target.runLog(workId).filter((run) => run.kind === 'image')
	expect(imageRuns.length).toBeGreaterThan(0)
	// Every image run carries a draw step whose completion the session emit
	// keys back to this chapter through task_dep.
	for (const run of imageRuns) {
		expect(run.steps.some((step) => step.purpose === 'draw')).toBe(true)
		const owner = project.database
			.prepare(
				`SELECT c.ref_id AS id FROM task_dep d
				JOIN task c ON c.task_id = d.task_id AND c.kind = 'chapter'
				JOIN task i ON i.task_id = d.depends_on AND i.kind = 'image'
				WHERE i.ref_id = ? AND i.work_id = ? AND d.soft = 0
				ORDER BY c.seq LIMIT 1`,
			)
			.get(run.ref, workId) as { id: string } | undefined
		expect(owner?.id).toBe('ch1')
	}
})

test('redoChapter reruns a published chapter and unprioritize is schema-clean', async () => {
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(worker.count('write:ch1')).toBe(1)
	target.continue(workId)
	await target.idle()
	expect(target.snapshot(workId).phase).toBe('done')
	target.redoChapter(workId, 'ch1')
	await target.idle()
	expect(worker.count('write:ch1')).toBe(2)
	const value = target.snapshot(workId)
	expect(validateSnapshot.validate(value).ok).toBe(true)
})

// A final regression guard: a failing write keeps the failure type intact so
// the redo guard rejection above is exercised against real pause states.
test('a failed chapter pauses the work and redo resumes it without the retry path', async () => {
	const worker = new ScriptedWorker()
	worker.script(
		'write:ch1',
		new ProductionTaskError('final', 'broken'),
		new ProductionTaskError('final', 'broken'),
		new ProductionTaskError('final', 'broken'),
	)
	const target = open(worker)
	target.start(workId, ['ch1'])
	target.confirmVisual(workId)
	await target.idle()
	expect(target.snapshot(workId).status).toBe('stopped')
	worker.script('write:ch1')
	target.redoChapter(workId, 'ch1')
	await target.idle()
	expect(target.snapshot(workId).chapters[0]?.status).not.toBe('waiting')
})
