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
	addCandidateVersion,
	finalizeCard,
	registerCards,
} from '../../packages/creator/src/project/visual-workbench'
import {
	ChapterScheduler,
	ProductionTaskError,
} from '../../packages/creator/src/scheduler/chapter'
import {
	readQueueWork,
	WorkQueue,
} from '../../packages/creator/src/scheduler/work-queue'
import { formatVersion, projectFiles } from '../../packages/format/src/model'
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
	// fx-ui §2 之后这行同时亮 visualPending——闸门未开时作品是「等待视觉
	// 定稿」，若像旧契约那样直接隐身，创作者没有任何入口发现它卡在定稿前。
	writePreparationState(project, workId, { status: 'done' })
	expect(readQueueWork(project.database, queueWork())).toMatchObject({
		status: 'preparing',
		preparation: { status: 'done' },
		visualPending: true,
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

test('evicting a removed work drops its startup-restored row and unavailable row', () => {
	const queue = new WorkQueue(() => {})
	// Restored at startup, never opened this run (no participant) — the
	// state a work awaiting confirm-first is in when the creator deletes it.
	queue.restore({
		...queueWork(),
		status: 'awaiting_confirm',
		reason: 'confirm_first',
	})
	queue.restore({
		bindingKey: 'gone-work',
		title: '读不到的作品',
		status: 'unavailable',
		reason: 'unreadable',
		detail: 'ENOENT',
	})
	expect(queue.snapshot().inactive).toHaveLength(2)
	queue.evict(workId)
	queue.evict('gone-work')
	expect(queue.snapshot()).toEqual({ active: null, queued: [], inactive: [] })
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

// ---- 「等待视觉定稿」投影（task06 契约修订 fx-ui §2）----
//
// confirm_visual 相位已死：章节行在放行门成立那一刻提交并当场恢复，等待
// 定稿的作品永不停在 awaiting_confirm。队列行的 visualPending 由持久行
// 重推导：视觉活动存在（visual_card/visual_candidate 行，或准备已跑过——
// idle/blocked/running 不算）且第一章放行门未开时，preparing/paused 条目
// 才带 visualPending: true；其余状态与缺席时不透字段。

function seedWorkbenchCards() {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
	])
}

function seedCandidate(cardId: string, costumeId = 'default') {
	addCandidateVersion(project, workId, {
		cardId,
		costumeId,
		entries: [
			{
				cachePath: `candidates/characters/${cardId}/${costumeId}/costume-1.webp`,
				source: 'batch',
			},
		],
	})
}

function finalizeWorkbench() {
	finalizeCard(project, workId, 'style')
	finalizeCard(project, workId, 'emilia')
}

test('a preparing work with draft visual cards carries visualPending', () => {
	// 准备跑完、工作台卡注册而画风未定时，作品是「等待视觉定稿」——
	// 队列行必须亮信号，创作者才能从书库/队列进工作台。
	seedWorkbenchCards()
	writePreparationState(project, workId, { status: 'done' })
	// 没有持久行以外的准备细节可回时（重启恢复路径），done 的准备本身
	// 不提供队列详情——但等待定稿的视觉活动让作品仍然可见。
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({
		status: 'preparing',
		visualPending: true,
	})
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
	// 活体会话喂的准备详情同样带上信号。
	const live = readQueueWork(project.database, queueWork(), {
		status: 'stopped',
		done: 4,
		total: 4,
	})
	expect(live).toMatchObject({ status: 'preparing', visualPending: true })
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [live] }),
	).toBe(true)
})

test('visualPending clears once the style and first-chapter characters are final', () => {
	seedWorkbenchCards()
	seedCandidate('emilia')
	finalizeWorkbench()
	writePreparationState(project, workId, { status: 'done' })
	const entry = readQueueWork(project.database, queueWork())
	// 闸门已开：信号必须消失（缺席而不是 false——opt 字段的省略语义），
	// 而准备 done 且闸门已开的作品没有任何可待办的事，队列不再显示它。
	expect(entry).toBeNull()
	// 还在跑准备的作品即使闸门开了也不亮信号。
	writePreparationState(project, workId, { status: 'running' })
	const running = readQueueWork(project.database, queueWork(), {
		status: 'running',
		activeStage: { id: 'candidates', done: 1, total: 3 },
		done: 1,
		total: 3,
	})
	expect(running).toMatchObject({ status: 'preparing' })
	expect(running).not.toHaveProperty('visualPending')
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [running] }),
	).toBe(true)
})

test('a partially finalized workbench still reports visualPending', () => {
	// 画风定稿但第一章主要角色未定稿——闸门未开，信号照亮。
	seedWorkbenchCards()
	seedCandidate('emilia')
	finalizeCard(project, workId, 'style')
	writePreparationState(project, workId, { status: 'done' })
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({ status: 'preparing', visualPending: true })
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
})

test('candidate rows alone count as visual activity even without card rows', () => {
	// 继承画风的续卷不注册自己的画风卡行——卡行可能为空而候选行在，
	// 视觉活动照样成立（与 session.ts workbenchVisual 的 visualActivity
	// 同一边界）。没有系列级 confirmed 画风时闸门未开。
	registerCards(project, workId, [
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
	])
	seedCandidate('emilia')
	writePreparationState(project, workId, { status: 'done' })
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({ status: 'preparing', visualPending: true })
})

test('inherited series-level style opens the gate without a work style card row', async () => {
	// 续卷继承画风：系列级 style.json 存在 confirmed 条目即「画风已定稿」
	// （styleFinal 的分层读——队列投影经 firstChapterReadyAt 共用同一份
	// 判定，不能重implement）。角色卡定稿后闸门开，信号消失。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [{ id: 'style', description: '低饱和水彩', status: 'confirmed' }],
	})
	registerCards(project, workId, [
		{ cardId: 'emilia', kind: 'character', firstChapter: true },
	])
	seedCandidate('emilia')
	writePreparationState(project, workId, { status: 'done' })
	// 角色未定稿：闸门未开，信号在。
	expect(readQueueWork(project.database, queueWork())).toMatchObject({
		status: 'preparing',
		visualPending: true,
	})
	// 角色定稿：继承的画风 + 全部第一章角色定稿 → 闸门开。
	finalizeCard(project, workId, 'emilia')
	expect(readQueueWork(project.database, queueWork())).toBeNull()
})

test('a work with no visual activity never carries visualPending', () => {
	// 纯写作路径：没有卡行、候选行，准备还在跑——视觉阶段从未发生，
	// 投影必须是缺席而不是 true。
	writePreparationState(project, workId, { status: 'running' })
	const entry = readQueueWork(project.database, queueWork(), {
		status: 'running',
		activeStage: { id: 'preview', done: 1, total: 3 },
		done: 1,
		total: 3,
	})
	expect(entry).toMatchObject({ status: 'preparing' })
	expect(entry).not.toHaveProperty('visualPending')
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
	// running 准备行不算视觉活动（开工前状态）：即使持久行写着 running，
	// 重启视角下它翻成 stopped 也不亮视觉待定。
	writePreparationState(project, workId, { status: 'running' })
	expect(readQueueWork(project.database, queueWork())).not.toHaveProperty(
		'visualPending',
	)
})

test('a crash-paused work with visual activity carries visualPending on the paused entry', () => {
	// 崩溃暂停 + 等待定稿叠加：条目的诚实身份仍是 paused/crashed
	// （崩溃才是要处理的事），但 visualPending 同时透出——书库按
	// 「视觉设定等你定稿」优先显示。
	seedWorkbenchCards()
	writePreparationState(project, workId, { status: 'done' })
	project.database
		.prepare(
			"UPDATE work SET status = 'paused', pause_reason = 'crashed' WHERE work_id = ?",
		)
		.run(workId)
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({
		status: 'paused',
		reason: 'crashed',
		visualPending: true,
	})
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
})

test('once chapter rows exist the entry never carries visualPending', async () => {
	// 章节行只在闸门成立时提交——开工后的作品按定义不是「等待定稿」，
	// 投影只附着在 preparing/paused 条目上，active/awaiting_confirm/
	// done 不透字段。
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	const entry = readQueueWork(project.database, queueWork())
	expect(entry?.status).toBe('awaiting_confirm')
	expect(entry).not.toHaveProperty('visualPending')
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
})

test('preparation done alone counts as visual activity and keeps the work visible', () => {
	// 准备跑完但工作台没注册任何卡（准备阶段没跑出视觉设定的退化路径）：
	// preparation done 行本身就是视觉活动证据——作品不能从队列消失，
	// 否则创作者没有任何入口能发现它卡在定稿前。
	writePreparationState(project, workId, { status: 'done' })
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({ status: 'preparing', visualPending: true })
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
})

test('idle/blocked preparation rows are not visual activity', () => {
	// idle/blocked 是开工前状态——工作台不该亮，队列也不该透信号；
	// blocked 的准备本身让作品可见（卡住要人处理），但不是因为视觉待定。
	writePreparationState(project, workId, { status: 'blocked' })
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({ status: 'preparing' })
	expect(entry).not.toHaveProperty('visualPending')
})

test('a legacy persisted confirm_visual row maps to confirm_first on the wire', () => {
	// fx-ui 之前的旧工程库可能留着 awaiting_confirm/confirm_visual 行
	// （确认点 1 废止前它是真实停留态；启动恢复只翻 active/queued 为
	// crashed，不动 awaiting_confirm）。wire schema 已不承认这个 reason，
	// 原样透出会让整份队列快照 schema-invalid。映射选择 confirm_first：
	// 此类作品的章节行已提交、制作未推进，诚实状态就是「待创作者确认后
	// 开工」——与 confirm_first 确认点同一语义。scheduler 行内恢复路径
	// （continueWork 按 DB reason 分支）不属于本投影的范围。
	const worker = new ScriptedWorker()
	const target = open(worker)
	target.start(workId, ['ch1'])
	// start 现行实现写的恰是 confirm_visual——借它把行摆成旧工程的持久
	// 状态；这里只验证投影读取时的 wire 输出与持久行不被改写。
	const entry = readQueueWork(project.database, queueWork())
	expect(entry).toMatchObject({
		status: 'awaiting_confirm',
		reason: 'confirm_first',
	})
	expect(
		validateQueue.check({ active: null, queued: [], inactive: [entry] }),
	).toBe(true)
	// 数据库行本身不被投影改写——持久真相原样保留。
	expect(
		(
			project.database
				.prepare('SELECT pause_reason AS reason FROM work WHERE work_id = ?')
				.get(workId) as { reason: string }
		).reason,
	).toBe('confirm_visual')
})
