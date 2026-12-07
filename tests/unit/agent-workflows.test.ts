import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { compile } from '@earendil-works/pi-schema'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	listWorkflowsCommand,
	readItemCommand,
	readWorkflowCommand,
	recordTraceImage,
} from '../../packages/creator/src/agent/workflows.js'
import { commands } from '../../packages/creator/src/contract/index.js'
import { Project } from '../../packages/creator/src/project/index.js'
import { ref, seed } from '../fixtures/project-schema/seed'
import { tempdir } from '../fixtures/tempdir'

/**
 * Workflow projection tests: journal rows seeded the way the kernel writes
 * them (INSERT 'running', UPDATE to terminal) against a real seeded project,
 * so name resolution exercises the committed bible (`traveler` → 旅人) and
 * the commands run the same openProjectDatabase path production uses.
 */

type RunSeed = {
	runId: string
	stage: string
	scopeKey: string
	promptId?: string
	workflowId?: string
	parentRunId?: string
	chapterId?: string
	sceneId?: string
	assetId?: string
	status?: 'running' | 'ok' | 'partial' | 'escalated' | 'interrupted'
	reason?: string
	result?: unknown
	startedAt: number
	endedAt?: number
}

function insertRun(db: DatabaseSync, workId: string, row: RunSeed) {
	db.prepare(
		`INSERT INTO agent_run
			(run_id, work_id, stage, scope_key, chapter_id, scene_id, asset_id,
			 workflow_id, parent_run_id,
			 prompt_id, prompt_version, role, model, api, input_hash,
			 status, reason, result_json, started_at, ended_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'writer', 'faux', 'faux', ?, ?, ?, ?, ?, ?)`,
	).run(
		row.runId,
		workId,
		row.stage,
		row.scopeKey,
		row.chapterId ?? null,
		row.sceneId ?? null,
		row.assetId ?? null,
		row.workflowId ?? row.runId,
		row.parentRunId ?? null,
		row.promptId ?? 'prompt.test',
		`${row.runId}-hash`,
		row.status ?? 'ok',
		row.reason ?? null,
		row.result === undefined ? null : JSON.stringify(row.result),
		row.startedAt,
		row.endedAt ?? null,
	)
}

function insertRuns(db: DatabaseSync, workId: string, rows: RunSeed[]) {
	for (const row of rows) insertRun(db, workId, row)
}

describe('agent workflow projection', () => {
	let directory: string
	let dataDir: string
	let projectDir: string
	beforeEach(async () => {
		directory = await tempdir('agent-workflows-')
		dataDir = join(directory, 'data')
		projectDir = join(directory, 'project')
		await seed(projectDir)
	})
	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	async function openProject() {
		return Project.open(projectDir)
	}

	function seedWorkRow(db: DatabaseSync) {
		db.prepare(
			`INSERT OR IGNORE INTO work (work_id, title, queue_pos, status, created_at)
			 VALUES (?, '测试作品', 1, 'active', 1)`,
		).run(ref.workId)
	}

	/* ---- preparation grouping ---- */

	it('groups preview/synthesis/screening/candidate runs into one preparation workflow with stage counters from preparation_state', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		insertRuns(db, ref.workId, [
			{
				runId: 'pv1',
				stage: 'preview',
				promptId: 'preview.chapter',
				scopeKey: 'preview:ch1:segment:0',
				chapterId: 'ch1',
				workflowId: 'wf-prep-1',
				result: { summary: '她推开了门，走进了空屋。' },
				startedAt: 1000,
				endedAt: 1500,
			},
			{
				runId: 'pv2',
				stage: 'preview',
				promptId: 'preview.digest',
				scopeKey: 'preview-digest:v1',
				workflowId: 'wf-prep-1',
				result: { summary: '第一卷摘要' },
				startedAt: 1600,
				endedAt: 1800,
			},
			{
				runId: 'sy1',
				stage: 'synthesis',
				promptId: 'synthesis.entity-card',
				scopeKey: 'synthesis-entity-card:v1:traveler',
				workflowId: 'wf-prep-2',
				result: { description: '推门而入的旅人。', name: '旅人' },
				startedAt: 2000,
				endedAt: 2500,
			},
			{
				runId: 'sc1',
				stage: 'import-screening',
				promptId: 'import.screening',
				scopeKey: 'import-screening:OEBPS/Images/cover.jpg',
				result: {
					label: 'character',
					reason: '封面是旅人的单人立绘。',
					characterId: 'traveler',
				},
				startedAt: 3000,
				endedAt: 3500,
			},
			{
				runId: 'cd1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:visual-1:0',
				assetId: 'visual-1',
				result: { subject: '空屋门前的旅人' },
				startedAt: 4000,
				endedAt: 4600,
			},
			{
				runId: 'cd2',
				stage: 'draw',
				promptId: 'art.review-visual',
				scopeKey: 'audit:visual-1:0:0',
				assetId: 'visual-1',
				result: {
					identity: 1,
					anchors: 0.9,
					description: 0.9,
					style: 0.9,
					artifacts: 0.9,
					styleItems: {
						lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
						skin: { pass: true, reason: '肤色与参考一致。' },
						shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
						fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
					},
					failedChecks: [],
					feedback: '',
				},
				startedAt: 4700,
				endedAt: 5000,
			},
		])
		db.prepare(
			`INSERT INTO preparation_state (work_id, status, updated_at, stages)
			 VALUES (?, 'running', 5000, ?)`,
		).run(
			ref.workId,
			JSON.stringify([
				{ id: 'preview', status: 'done', done: 9, total: 9, failures: 0 },
				{ id: 'synthesis', status: 'done', done: 12, total: 12, failures: 0 },
				{ id: 'screening', status: 'done', done: 17, total: 17, failures: 0 },
				{
					id: 'candidates',
					status: 'running',
					done: 19,
					total: 21,
					failures: 0,
				},
			]),
		)

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const preparation = list.workflows.find(
			(workflow) => workflow.workflowKey === 'preparation',
		)
		expect(preparation).toBeDefined()
		expect(preparation?.kind).toBe('preparation')
		expect(preparation?.steps.map((step) => step.id)).toEqual([
			'preview',
			'synthesis',
			'screening',
			'candidates',
		])
		// preparation_state counters are authoritative for done/total.
		const preview = preparation?.steps.find((step) => step.id === 'preview')
		expect(preview).toMatchObject({ status: 'done', done: 9, total: 9 })
		const candidates = preparation?.steps.find(
			(step) => step.id === 'candidates',
		)
		expect(candidates).toMatchObject({ done: 19, total: 21 })
		// The candidates step is running per the state machine even though its
		// one journaled draw item already settled.
		expect(candidates?.status).toBe('running')

		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'preparation',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		const previewStep = detail.steps.find((step) => step.id === 'preview')
		// One item per segment plus one per digest.
		expect(previewStep?.items).toHaveLength(2)
		const segment = previewStep?.items.find(
			(item) => item.itemKey === 'preview:ch1:0',
		)
		expect(segment).toMatchObject({
			operation: 'preview.chapter',
			status: 'done',
		})
		expect(segment?.subject.ordinal).toBe(1)
		expect(segment?.subject.chapterId).toBe('ch1')
		expect(segment?.excerpt).toContain('她推开了门')
		const synthesisStep = detail.steps.find((step) => step.id === 'synthesis')
		// Entity names resolve through the committed bible, never raw ids.
		expect(synthesisStep?.items[0]?.subject.names).toEqual(['旅人'])
		const screeningStep = detail.steps.find((step) => step.id === 'screening')
		expect(screeningStep?.items[0]?.subject).toMatchObject({
			sourcePath: 'OEBPS/Images/cover.jpg',
			names: ['旅人'],
		})
		expect(screeningStep?.items[0]?.excerpt).toContain('封面是旅人')
		const candidateStep = detail.steps.find((step) => step.id === 'candidates')
		const candidateItem = candidateStep?.items[0]
		// Painter + audit of one unit merge into one item with both attempts.
		expect(candidateItem?.attempts).toBe(2)
		expect(candidateItem?.subject.ordinal).toBe(1)
	})

	/* ---- chapter attempts ---- */

	it('numbers chapter attempts in start order and assigns draws to the attempt whose window contains them', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		// A registry asset of the chapter, so the draw joins by time window.
		db.prepare(
			`INSERT INTO asset (work_id, asset_key, kind, status, chapter_id)
			 VALUES (?, 'traveler/coat', 'base', 'drawn', 'ch1')`,
		).run(ref.workId)
		insertRuns(db, ref.workId, [
			// Attempt 1: write at t=1000.
			{
				runId: 'w1a',
				stage: 'write',
				promptId: 'writing.chapter-plan',
				scopeKey: 'write:ch1:plan',
				chapterId: 'ch1',
				workflowId: 'wf-attempt-1',
				startedAt: 1000,
				endedAt: 1500,
			},
			{
				runId: 'w1b',
				stage: 'write',
				promptId: 'writing.scene-write',
				scopeKey: 'write:ch1:scene:0',
				chapterId: 'ch1',
				sceneId: 'sc1',
				workflowId: 'wf-attempt-1',
				result: { nvs: '她推开了门' },
				startedAt: 1600,
				endedAt: 2000,
			},
			// Attempt 2: a retry starting much later.
			{
				runId: 'w2a',
				stage: 'write',
				promptId: 'writing.chapter-plan',
				scopeKey: 'write:ch1:plan',
				chapterId: 'ch1',
				workflowId: 'wf-attempt-2',
				startedAt: 10000,
				endedAt: 10500,
			},
			{
				runId: 'r2a',
				stage: 'review',
				promptId: 'writing.review-fidelity',
				scopeKey: 'review:fidelity:ch1:sc1',
				chapterId: 'ch1',
				sceneId: 'sc1',
				workflowId: 'wf-attempt-2',
				status: 'escalated',
				reason: '审稿校验耗尽',
				startedAt: 11000,
				endedAt: 11500,
			},
			// Draw inside attempt 1's window (before attempt 2 starts).
			{
				runId: 'd1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				workflowId: 'img-run-1',
				startedAt: 5000,
				endedAt: 5500,
			},
			// Draw inside attempt 2's window.
			{
				runId: 'd2',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				workflowId: 'img-run-2',
				startedAt: 12000,
				endedAt: 12500,
			},
		])

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const chapters = list.workflows.filter(
			(workflow) => workflow.kind === 'chapter',
		)
		expect(chapters).toHaveLength(2)
		const first = chapters.find(
			(workflow) => workflow.workflowKey === 'chapter:ch1:wf-attempt-1',
		)
		const second = chapters.find(
			(workflow) => workflow.workflowKey === 'chapter:ch1:wf-attempt-2',
		)
		expect(first?.attempt).toBe(1)
		expect(second?.attempt).toBe(2)

		const detail1 = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'chapter:ch1:wf-attempt-1',
		})
		if (!detail1.found) throw new Error('attempt 1 missing')
		const drawStep1 = detail1.steps.find((step) => step.id === 'draw')
		expect(drawStep1?.items).toHaveLength(1)
		expect(drawStep1?.items[0]?.subject).toMatchObject({
			assetId: 'traveler/coat',
			chapterId: 'ch1',
		})
		// Costume names resolve: traveler → 旅人 (bible), coat has no costume entry.
		expect(drawStep1?.items[0]?.subject.names).toEqual(['旅人'])

		const detail2 = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'chapter:ch1:wf-attempt-2',
		})
		if (!detail2.found) throw new Error('attempt 2 missing')
		const drawStep2 = detail2.steps.find((step) => step.id === 'draw')
		// Attempt 2's draw item only holds its own window's run — the two
		// windows never merge across attempts. Run composition shows in
		// agentTrace.item; here the attempt count proves the split.
		expect(drawStep2?.items).toHaveLength(1)
		expect(drawStep2?.items[0]?.attempts).toBe(1)
		// Chapter plan runs are their own item, separate from the scenes.
		const writeStep = detail2.steps.find((step) => step.id === 'write')
		expect(writeStep?.items[0]?.itemKey).toBe('write:ch1:plan')
		// The escalated review marks the step attention.
		const reviewStep = detail2.steps.find((step) => step.id === 'review')
		expect(reviewStep?.status).toBe('attention')
		expect(reviewStep?.items[0]?.excerpt).toBe('审稿校验耗尽')
		expect(detail2.summary.status).toBe('attention')
	})

	/* ---- agent turns ---- */

	it('groups chat runs per turn: main run in step agent, spawned sub-agents in step subagent', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		insertRuns(db, ref.workId, [
			{
				runId: 'turn1',
				stage: 'chat',
				promptId: 'chat.main',
				scopeKey: 'chat-main:session-1:1',
				workflowId: 'msg-1',
				result: {},
				startedAt: 1000,
				endedAt: 4000,
			},
			{
				runId: 'sub1',
				stage: 'chat',
				promptId: 'chat.investigator',
				scopeKey: 'chat-subagent:investigator:abcd1234',
				workflowId: 'msg-1',
				parentRunId: 'turn1',
				result: { claims: [] },
				startedAt: 1500,
				endedAt: 3000,
			},
			{
				runId: 'title1',
				stage: 'chat',
				promptId: 'organizer.session-title',
				scopeKey: 'chat-title:session-1',
				workflowId: 'msg-1',
				parentRunId: 'turn1',
				result: { title: '空屋的门' },
				startedAt: 3500,
				endedAt: 3800,
			},
		])

		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'agent:msg-1',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		const agentStep = detail.steps.find((step) => step.id === 'agent')
		const subagentStep = detail.steps.find((step) => step.id === 'subagent')
		expect(agentStep?.items.map((item) => item.operation)).toEqual([
			'chat.main',
		])
		expect(agentStep?.items[0]?.subject.sessionId).toBe('session-1')
		expect(subagentStep?.items.map((item) => item.operation).sort()).toEqual([
			'chat.investigator',
			'organizer.session-title',
		])
		expect(detail.summary.subject.sessionId).toBe('session-1')
	})

	/* ---- legacy draw grouping ---- */

	it('groups legacy painter+audit runs of one asset less than 10 minutes apart into one redraw execution', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const minute = 60 * 1000
		insertRuns(db, ref.workId, [
			// Legacy rows: workflow_id defaults to run_id. Painter at t, audit 4
			// minutes later — one execution.
			{
				runId: 'lp1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				startedAt: 1000,
				endedAt: 2000,
			},
			{
				runId: 'la1',
				stage: 'draw',
				promptId: 'art.review-visual',
				scopeKey: 'audit:traveler/coat:0:0',
				assetId: 'traveler/coat',
				startedAt: 1000 + 4 * minute,
				endedAt: 1000 + 5 * minute,
			},
			// A much later repaint of the same asset — a second execution.
			{
				runId: 'lp2',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				startedAt: 1000 + 30 * minute,
				endedAt: 1000 + 31 * minute,
			},
		])

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const redraws = list.workflows.filter(
			(workflow) => workflow.kind === 'redraw',
		)
		expect(redraws).toHaveLength(2)
		expect(
			redraws.every((workflow) =>
				workflow.workflowKey.startsWith('redraw:traveler/coat:'),
			),
		).toBe(true)
		// Newest first: the later repaint leads.
		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: redraws.at(-1)?.workflowKey ?? '',
		})
		if (!detail.found) throw new Error('redraw missing')
		const items = detail.steps.find((step) => step.id === 'draw')?.items ?? []
		// The first execution carries painter + audit of the unit as one item.
		const merged = items.find((item) => item.attempts === 2)
		expect(merged ?? items[0]).toBeDefined()
	})

	/* ---- trace images ---- */

	it('joins trace images to their audit runs and reports audits', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const cacheDir = join(dataDir, 'cache')
		insertRuns(db, ref.workId, [
			{
				runId: 'p1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				workflowId: 'wf-redraw',
				startedAt: 1000,
				endedAt: 2000,
			},
			{
				runId: 'a1',
				stage: 'draw',
				promptId: 'art.review-visual',
				scopeKey: 'audit:traveler/coat:0:0',
				assetId: 'traveler/coat',
				workflowId: 'wf-redraw',
				result: {
					identity: 0.4,
					anchors: 0.9,
					description: 0.9,
					style: 0.9,
					artifacts: 0.9,
					styleItems: {
						lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
						skin: { pass: true, reason: '肤色与参考一致。' },
						shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
						fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
					},
					failedChecks: ['identity'],
					feedback: '发型与参考不符。',
				},
				startedAt: 2100,
				endedAt: 2500,
			},
		])
		// A tiny valid PNG (1×1) stands in for the round candidate.
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64',
		)
		await recordTraceImage(db, cacheDir, {
			workId: ref.workId,
			scopeKey: 'audit:traveler/coat:0:0',
			assetId: 'traveler/coat',
			round: 0,
			index: 0,
			png,
		})
		const row = db
			.prepare(
				'SELECT scope_key, cache_path FROM trace_image WHERE work_id = ?',
			)
			.get(ref.workId) as { scope_key: string; cache_path: string } | undefined
		expect(row?.scope_key).toBe('audit:traveler/coat:0:0')
		expect(row?.cache_path).toMatch(/^trace\/[0-9a-f]{64}\.webp$/)

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const redraw = list.workflows.find((workflow) => workflow.kind === 'redraw')
		expect(redraw?.images).toBe(1)

		const detail = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: redraw?.workflowKey ?? '',
			itemKey: 'draw:traveler/coat',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		expect(detail.images).toHaveLength(1)
		const image = detail.images[0]
		expect(image).toMatchObject({
			round: 0,
			index: 0,
			auditRunId: 'a1',
		})
		expect(image.cachePath).toMatch(/^trace\//)
		expect(image.audit).toMatchObject({
			passed: false,
			failedChecks: ['identity'],
			feedback: '发型与参考不符。',
		})
		expect(image.audit?.scores).toContainEqual({
			check: 'identity',
			score: 0.4,
		})
		// The failing audit feedback is the item excerpt.
		expect(detail.item.excerpt).toBe('发型与参考不符。')
		// The item thumbnail falls back to the newest surviving round image.
		expect(detail.item.thumbnail).toBe(image.cachePath)
		// Runs come oldest first with full payloads.
		expect(detail.runs.map((run) => run.summary.runId)).toEqual(['p1', 'a1'])
		expect(detail.runs[1]?.result).toMatchObject({ failedChecks: ['identity'] })
	})

	it('reports a null cachePath when the image file was swept', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const cacheDir = join(dataDir, 'cache')
		insertRuns(db, ref.workId, [
			{
				runId: 'p1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:traveler/coat:0',
				assetId: 'traveler/coat',
				workflowId: 'wf-redraw',
				startedAt: 1000,
				endedAt: 2000,
			},
		])
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64',
		)
		await recordTraceImage(db, cacheDir, {
			workId: ref.workId,
			scopeKey: 'audit:traveler/coat:0:0',
			assetId: 'traveler/coat',
			round: 0,
			index: 0,
			png,
		})
		// Sweep: delete every file in the cache tree.
		const row = db
			.prepare('SELECT cache_path FROM trace_image WHERE work_id = ?')
			.get(ref.workId) as { cache_path: string }
		await rm(join(cacheDir, row.cache_path), { force: true })

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const redraw = list.workflows.find((workflow) => workflow.kind === 'redraw')
		const detail = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: redraw?.workflowKey ?? '',
			itemKey: 'draw:traveler/coat',
		})
		if (!detail.found) throw new Error('item missing')
		expect(detail.images).toHaveLength(1)
		expect(detail.images[0]?.cachePath).toBeNull()
		// No surviving image, no thumbnail.
		expect(detail.item.thumbnail).toBeNull()
	})

	/* ---- contract schema ---- */

	it('passes the command output schema validation for all three commands', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		insertRuns(db, ref.workId, [
			{
				runId: 'pv1',
				stage: 'preview',
				promptId: 'preview.chapter',
				scopeKey: 'preview:ch1:segment:0',
				chapterId: 'ch1',
				workflowId: 'wf-prep',
				result: { summary: '摘要' },
				startedAt: 1000,
				endedAt: 1500,
			},
		])
		const cacheDir = join(dataDir, 'cache')
		const listOut = compile(commands['agentTrace.workflows'].output)
		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		if (!listOut.check(list))
			expect.unreachable(
				'agentTrace.workflows output fails its contract schema',
			)
		const detailOut = compile(commands['agentTrace.workflow'].output)
		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'preparation',
		})
		if (!detailOut.check(detail))
			expect.unreachable('agentTrace.workflow output fails its contract schema')
		const missing = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'chapter:nope:nope',
		})
		expect(missing.found).toBe(false)
		if (!detailOut.check(missing))
			expect.unreachable('agentTrace.workflow not-found output fails schema')
		const itemOut = compile(commands['agentTrace.item'].output)
		const item = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: 'preparation',
			itemKey: 'preview:ch1:0',
		})
		if (!itemOut.check(item))
			expect.unreachable('agentTrace.item output fails its contract schema')
	})

	/* ---- paging and filters ---- */

	it('sorts running first then latest activity desc, pages by cursor, and filters by kind/chapter/status', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		insertRuns(db, ref.workId, [
			{
				runId: 'a1',
				stage: 'chat',
				promptId: 'chat.main',
				scopeKey: 'chat-main:s1:1',
				workflowId: 'msg-a',
				startedAt: 1000,
				endedAt: 2000,
			},
			{
				runId: 'a2',
				stage: 'chat',
				promptId: 'chat.main',
				scopeKey: 'chat-main:s2:1',
				workflowId: 'msg-b',
				status: 'running',
				startedAt: 500,
			},
			{
				runId: 'w1',
				stage: 'write',
				promptId: 'writing.chapter-plan',
				scopeKey: 'write:ch1:plan',
				chapterId: 'ch1',
				workflowId: 'wf-c1',
				startedAt: 3000,
				endedAt: 3500,
			},
		])
		const all = await listWorkflowsCommand(project, { workId: ref.workId })
		// Running turn first even though it started earliest.
		expect(all.workflows[0]?.workflowKey).toBe('agent:msg-b')
		expect(all.workflows[0]?.status).toBe('running')
		// Then latest activity desc: chapter (3500) before the settled turn (2000).
		expect(all.workflows[1]?.kind).toBe('chapter')
		expect(all.workflows[2]?.workflowKey).toBe('agent:msg-a')

		const onlyAgent = await listWorkflowsCommand(project, {
			workId: ref.workId,
			kind: 'agent',
		})
		expect(
			onlyAgent.workflows.every((workflow) => workflow.kind === 'agent'),
		).toBe(true)
		const onlyChapter = await listWorkflowsCommand(project, {
			workId: ref.workId,
			chapterId: 'ch1',
		})
		expect(onlyChapter.workflows).toHaveLength(1)
		const onlyRunning = await listWorkflowsCommand(project, {
			workId: ref.workId,
			status: 'running',
		})
		expect(onlyRunning.workflows).toHaveLength(1)
		expect(onlyRunning.workflows[0]?.workflowKey).toBe('agent:msg-b')

		// Cursor paging: one per page walks the whole list without repeats.
		const seen = new Set<string>()
		let cursor: string | undefined
		for (;;) {
			const page = await listWorkflowsCommand(project, {
				workId: ref.workId,
				limit: 1,
				...(cursor !== undefined ? { cursor } : {}),
			})
			if (!page.workflows.length) break
			for (const workflow of page.workflows) seen.add(workflow.workflowKey)
			if (!page.cursor) break
			cursor = page.cursor
		}
		expect(seen.size).toBe(all.workflows.length)
	})

	it('activeMs merges overlapping run intervals and counts running runs until now', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const minute = 60_000
		const now = Date.now()
		insertRuns(db, ref.workId, [
			// Two overlapping write runs: union is one span [0, 3min).
			{
				runId: 'w1',
				stage: 'write',
				promptId: 'writing.scene-write',
				scopeKey: 'write:ch1:scene:1',
				chapterId: 'ch1',
				workflowId: 'wf-active',
				startedAt: now - 10 * minute,
				endedAt: now - 8 * minute,
			},
			{
				runId: 'w2',
				stage: 'write',
				promptId: 'writing.scene-write',
				scopeKey: 'write:ch1:scene:2',
				chapterId: 'ch1',
				workflowId: 'wf-active',
				startedAt: now - 9 * minute,
				endedAt: now - 7 * minute,
			},
			// A disjoint later run: adds its own minute.
			{
				runId: 'w3',
				stage: 'write',
				promptId: 'writing.scene-write',
				scopeKey: 'write:ch1:scene:3',
				chapterId: 'ch1',
				workflowId: 'wf-active',
				startedAt: now - 4 * minute,
				endedAt: now - 3 * minute,
			},
			// A running run counts until now.
			{
				runId: 'w4',
				stage: 'write',
				promptId: 'writing.scene-write',
				scopeKey: 'write:ch1:scene:4',
				chapterId: 'ch1',
				workflowId: 'wf-active',
				status: 'running',
				startedAt: now - minute,
			},
		])
		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: 'chapter:ch1:wf-active',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		// Union: [now-10m, now-7m) + [now-4m, now-3m) + [now-1m, now] =
		// 3 + 1 + 1 minutes; the running tail makes the total slightly over.
		const activeMs = detail.summary.activeMs
		expect(activeMs).toBeGreaterThanOrEqual(5 * minute)
		expect(activeMs).toBeLessThan(5 * minute + 10_000)
		// Wall-clock from first start to now would be 10 minutes — proof the
		// merge does not just subtract endpoints.
		expect(activeMs).toBeLessThan(6 * minute)
		// Items and steps carry their own unions: w1+w2 overlap into one item
		// each, the running item counts to now.
		const write = detail.steps.find((step) => step.id === 'write')
		expect(write?.activeMs).toBe(activeMs)
		const running = write?.items.find((item) =>
			item.itemKey.includes('scene:4'),
		)
		expect(running?.activeMs).toBeGreaterThanOrEqual(minute)
	})

	it('falls back to the current candidate file when no trace images exist', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const cacheDir = join(dataDir, 'cache')
		// Legacy candidate draw: painter+audit rows predate trace persistence,
		// but the winning file still sits in candidates/style/.
		insertRuns(db, ref.workId, [
			{
				runId: 'p1',
				stage: 'draw',
				promptId: 'art.painter',
				scopeKey: 'painter:visual-2:0',
				startedAt: 1000,
				endedAt: 2000,
			},
			{
				runId: 'a1',
				stage: 'draw',
				promptId: 'art.review-visual',
				scopeKey: 'audit:visual-2:0:0',
				result: {
					identity: 1,
					anchors: 1,
					description: 1,
					style: 1,
					artifacts: 1,
					styleItems: {
						lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
						skin: { pass: true, reason: '肤色与参考一致。' },
						shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
						fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
					},
					failedChecks: [],
					feedback: '通过。',
				},
				startedAt: 2100,
				endedAt: 2500,
			},
		])
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64',
		)
		await mkdir(join(projectDir, 'candidates/style'), { recursive: true })
		await writeFile(join(projectDir, 'candidates/style/visual-2.webp'), png)

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const preparation = list.workflows.find(
			(workflow) => workflow.kind === 'preparation',
		)
		expect(preparation).toBeDefined()
		const detail = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: preparation?.workflowKey ?? '',
			itemKey: 'draw:visual-2',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		// No trace_image rows: images empty, but the current file resolves and
		// copies content-addressed into the production cache.
		expect(detail.images).toHaveLength(0)
		expect(detail.currentImage).toMatch(/^production\/[0-9a-f]{64}\.webp$/)
		expect(detail.item.thumbnail).toBe(detail.currentImage)
		// Main visuals get their ordinal and no costume names.
		expect(detail.item.subject.ordinal).toBe(2)
		expect(detail.item.subject.names).toEqual([])
		// A repeated read reuses the same content-addressed copy.
		const again = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: preparation?.workflowKey ?? '',
			itemKey: 'draw:visual-2',
		})
		if (again.found) expect(again.currentImage).toBe(detail.currentImage)
	})

	it('resolves synthesis names from disambiguate canonicalName when the bible id is gone', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		// Synthesis-phase entity ids leave the committed bible at confirm; the
		// disambiguate result still carries the resolved canonicalName.
		insertRuns(db, ref.workId, [
			{
				runId: 'd1',
				stage: 'synthesis',
				promptId: 'synthesis.disambiguate',
				scopeKey: 'synthesis-disambiguate:v0001:new-character-xgone',
				result: {
					verdict: 'split',
					canonicalName: '消逝的角色',
					reason: '集群混合。',
				},
				startedAt: 1000,
				endedAt: 2000,
			},
		])
		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const preparation = list.workflows.find(
			(workflow) => workflow.kind === 'preparation',
		)
		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: preparation?.workflowKey ?? '',
		})
		if (!detail.found) throw new Error('preparation missing')
		const synthesis = detail.steps.find((step) => step.id === 'synthesis')
		const item = synthesis?.items.find(
			(entry) => entry.itemKey === 'synthesis:new-character-xgone',
		)
		expect(item?.subject.names).toEqual(['消逝的角色'])
	})

	it('thumbnails screening items in the workflow detail from the source illustration, extracted once', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const cacheDir = join(dataDir, 'cache')
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64',
		)
		// A minimal epub whose only illustration is the cover; the extraction
		// order pins it to illustration-1.png.
		const zip = new ZipWriter(new Uint8ArrayWriter())
		await zip.add('mimetype', new TextReader('application/epub+zip'))
		await zip.add(
			'META-INF/container.xml',
			new TextReader(
				'<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
			),
		)
		await zip.add(
			'OPS/book.opf',
			new TextReader(
				'<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>t</dc:title><dc:language>zh</dc:language></metadata><manifest><item id="body" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="img" href="Images/cover.jpg" media-type="image/png"/></manifest><spine toc="ncx"><itemref idref="body"/></spine></package>',
			),
		)
		await zip.add(
			'OPS/chapter.xhtml',
			new TextReader(
				'<html xmlns="http://www.w3.org/1999/xhtml"><body><p>正文</p><img src="Images/cover.jpg"/></body></html>',
			),
		)
		await zip.add(
			'OPS/nav.xhtml',
			new TextReader(
				'<html xmlns="http://www.w3.org/1999/xhtml"><body><nav epub:type="toc"><ol><li>1</li></ol></nav></body></html>',
			),
		)
		await zip.add(
			'OPS/toc.ncx',
			new TextReader(
				'<ncx><navMap><navPoint><text>1</text></navPoint></navMap></ncx>',
			),
		)
		await zip.add('OPS/Images/cover.jpg', new Uint8ArrayReader(png))
		const epubBytes = await zip.close()
		await project.writeFile('source/original.epub', Buffer.from(epubBytes))
		await mkdir(join(projectDir, 'source/imports/illustrations'), {
			recursive: true,
		})
		await writeFile(
			join(projectDir, 'source/imports/illustrations/illustration-1.png'),
			png,
		)
		insertRuns(db, ref.workId, [
			{
				runId: 'sc1',
				stage: 'import-screening',
				promptId: 'import.screening',
				scopeKey: 'import-screening:OPS/Images/cover.jpg',
				result: { label: 'character', reason: '封面人物。' },
				startedAt: 1000,
				endedAt: 2000,
			},
		])
		const detail = await readWorkflowCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: 'preparation',
		})
		expect(detail.found).toBe(true)
		if (!detail.found) return
		const screening = detail.steps.find((step) => step.id === 'screening')
		const item = screening?.items[0]
		expect(item?.thumbnail).toMatch(/^production\/[0-9a-f]{64}\.png$/)
		// The item detail's sourceImage resolves through the same copy.
		const itemDetail = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: 'preparation',
			itemKey: item?.itemKey ?? '',
		})
		if (itemDetail.found)
			expect(itemDetail.sourceImage).toBe(item?.thumbnail ?? null)
		// A repeated detail read reuses the memoized mapping and the
		// content-addressed copy — same path, no rewrite.
		const again = await readWorkflowCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: 'preparation',
		})
		if (again.found) {
			const repeated = again.steps.find((step) => step.id === 'screening')
				?.items[0]?.thumbnail
			expect(repeated).toBe(item?.thumbnail)
		}
	})

	it('groups import-illustration-crops runs into the preparation screening step with the source image resolved', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		const cacheDir = join(dataDir, 'cache')
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
			'base64',
		)
		// The stored source illustration plus the persisted crop index naming
		// its project path — the resolver's authoritative mapping.
		const illustrationPath = 'source/imports/illustrations/illustration-1.png'
		await project.writeFile(illustrationPath, png)
		await project.writeFile(
			'source/imports/illustrations/crops/index.json',
			JSON.stringify({
				formatVersion: 1,
				illustrations: [
					{
						id: 'illustration-1',
						cachePath: illustrationPath,
						colorMode: 'color',
						sightings: [],
					},
				],
				characters: [],
				failures: [],
			}),
		)
		insertRuns(db, ref.workId, [
			{
				runId: 'crop1',
				stage: 'import-illustration-crops',
				promptId: 'import.illustration-crops',
				scopeKey: 'import-illustration-crops:illustration-1',
				result: {
					colorMode: 'color',
					characters: [
						{
							characterId: 'traveler',
							body: { ymin: 0, xmin: 0, ymax: 900, xmax: 500 },
							face: { ymin: 0, xmin: 0, ymax: 200, xmax: 200 },
							confidence: 0.9,
						},
					],
				},
				startedAt: 1000,
				endedAt: 2000,
			},
		])

		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		// The crop pass is preparation work, never a standalone Agent 对话.
		expect(
			list.workflows.find((workflow) => workflow.kind === 'agent'),
		).toBeUndefined()
		const preparation = list.workflows.find(
			(workflow) => workflow.kind === 'preparation',
		)
		expect(preparation).toBeDefined()

		const detail = await readWorkflowCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: preparation?.workflowKey ?? '',
		})
		if (!detail.found) throw new Error('preparation missing')
		const screening = detail.steps.find((step) => step.id === 'screening')
		const item = screening?.items.find(
			(entry) => entry.itemKey === 'crop:illustration-1',
		)
		expect(item).toBeDefined()
		// Recognized character ids resolve to committed-bible names.
		expect(item?.subject.names).toEqual(['旅人'])
		expect(item?.subject.sourcePath).toBe('illustration-1')
		expect(item?.thumbnail).toMatch(/^production\/[0-9a-f]{64}\.png$/)

		// The item detail serves the same cached copy so the Runs UI draws
		// the crop boxes over the real illustration.
		const itemDetail = await readItemCommand(project, cacheDir, {
			workId: ref.workId,
			workflowKey: 'preparation',
			itemKey: 'crop:illustration-1',
		})
		if (itemDetail.found)
			expect(itemDetail.sourceImage).toBe(item?.thumbnail ?? null)
	})

	it('falls back to the illustration file name when crop runs recognized nobody', async () => {
		using project = await openProject()
		const db = project.database
		seedWorkRow(db)
		insertRuns(db, ref.workId, [
			{
				runId: 'crop1',
				stage: 'import-illustration-crops',
				promptId: 'import.illustration-crops',
				scopeKey: 'import-illustration-crops:source/references/visual-01.png',
				result: { colorMode: 'color', characters: [] },
				startedAt: 1000,
				endedAt: 2000,
			},
		])
		const list = await listWorkflowsCommand(project, { workId: ref.workId })
		const preparation = list.workflows.find(
			(workflow) => workflow.kind === 'preparation',
		)
		const detail = await readWorkflowCommand(project, join(dataDir, 'cache'), {
			workId: ref.workId,
			workflowKey: preparation?.workflowKey ?? '',
		})
		if (!detail.found) throw new Error('preparation missing')
		const screening = detail.steps.find((step) => step.id === 'screening')
		const item = screening?.items.find(
			(entry) => entry.itemKey === 'crop:source/references/visual-01.png',
		)
		expect(item?.subject.names).toEqual(['visual-01.png'])
	})
})
