import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import type { CommandInput, CommandOutput } from '../contract/index.js'
import { extractEpub } from '../import/epub/index.js'
import { readIllustrationCropIndex } from '../import/wizard/illustration-crops.js'
import type { Project } from '../project/index.js'
import { cache as cacheProductionFile } from '../project/production/bindings.js'
import { resolveRegistry } from '../project/series/resolve.js'
import { readCommittedBible } from '../synthesis/patch/index.js'
import {
	type AgentTraceUsage,
	agentRunStats,
	listAgentEvents,
} from './trace.js'

/**
 * Workflow projection of the run journal, backing the run-history commands
 * `agentTrace.workflows` / `agentTrace.workflow` / `agentTrace.item`.
 *
 * Raw `agent_run` rows group into workflow executions:
 * - `preparation` (one per work): preview / synthesis / import-screening
 *   runs plus candidate draws (main visuals, costume candidates, including
 *   confirm-page regeneration redraws), in pipeline step order.
 * - `chapter:<chapterId>:<workflowId>`: one production attempt of one
 *   chapter; registry-asset draws inside the attempt's time window join its
 *   draw step.
 * - `agent:<workflowId>`: one Novelive Agent turn (main turn plus title /
 *   rules / compaction runs as `agent` items, parent_run_id runs as
 *   `subagent` items).
 * - `redraw:<assetId>:<workflowId>`: every remaining draw — one per asset
 *   and workflow. Legacy rows (workflow_id == run_id) re-group painter +
 *   audit runs of one asset less than 10 minutes apart into one execution.
 *
 * Queries are a handful of indexed SQL passes per command; everything else
 * is in-memory grouping over the work's run rows (hundreds of rows — never
 * per-run loops back into SQL).
 */

type SqlRow = Record<string, unknown>

type RunStatus = 'running' | 'ok' | 'partial' | 'escalated' | 'interrupted'

type RunRow = {
	runId: string
	parentRunId: string | null
	workflowId: string
	reusedFromRunId: string | null
	stage: string
	scopeKey: string
	chapterId: string | null
	sceneId: string | null
	assetId: string | null
	promptId: string
	promptVersion: number
	role: string
	model: string
	status: RunStatus
	reason: string | null
	startedAt: number
	endedAt: number | null
	usage: AgentTraceUsage | null
	unresolvedCount: number
	unresolved: unknown
	result: unknown
}

type StepId =
	| 'preview'
	| 'synthesis'
	| 'screening'
	| 'candidates'
	| 'write'
	| 'review'
	| 'stage'
	| 'draw'
	| 'agent'
	| 'subagent'

type FlowStatus = 'running' | 'done' | 'attention' | 'stopped'
type StepStatus = 'waiting' | FlowStatus

type Subject = {
	chapterId: string | null
	sceneId: string | null
	assetId: string | null
	sessionId: string | null
	names: string[]
	sourcePath: string | null
	ordinal: number | null
}

type Item = {
	itemKey: string
	stepId: StepId
	operation: string
	subject: Subject
	status: FlowStatus
	startedAt: number
	endedAt: number | null
	activeMs: number
	usage: AgentTraceUsage | null
	attempts: number
	reused: boolean
	thumbnail: string | null
	excerpt: string | null
	runs: RunRow[]
	activityAt: number
}

type Step = {
	id: StepId
	status: StepStatus
	startedAt: number | null
	endedAt: number | null
	activeMs: number
	done: number
	total: number
	items: Item[]
}

type Workflow = {
	workflowKey: string
	kind: 'preparation' | 'chapter' | 'agent' | 'redraw'
	subject: Subject
	attempt: number
	status: FlowStatus
	startedAt: number
	endedAt: number | null
	activeMs: number
	usage: AgentTraceUsage | null
	images: number
	runCount: number
	steps: Step[]
	activityAt: number
}

type NameResolution = {
	assetNames: (assetId: string) => string[]
	entityName: (entityId: string) => string | undefined
}

type VisualAuditShape = {
	passed: boolean
	scores: { check: string; score: number }[]
	failedChecks: string[]
	feedback: string
}

function textOrNull(value: unknown): string | null {
	return typeof value === 'string' && value.length ? value : null
}

function parseJson(json: unknown): unknown {
	if (typeof json !== 'string' || !json.length) return undefined
	try {
		return JSON.parse(json)
	} catch {
		return undefined
	}
}

function usageOf(json: unknown): AgentTraceUsage | null {
	const parsed: unknown = parseJson(json)
	if (!parsed || typeof parsed !== 'object') return null
	const number = (key: string) =>
		key in parsed && typeof parsed[key as keyof typeof parsed] === 'number'
			? (parsed[key as keyof typeof parsed] as number)
			: 0
	return {
		input: number('input'),
		output: number('output'),
		cacheRead: number('cacheRead'),
		cacheWrite: number('cacheWrite'),
		totalTokens: number('totalTokens'),
	}
}

function rowOf(row: SqlRow): RunRow {
	const unresolved = parseJson(row.unresolved_json)
	return {
		runId: String(row.run_id),
		parentRunId: textOrNull(row.parent_run_id),
		workflowId: textOrNull(row.workflow_id) ?? String(row.run_id),
		reusedFromRunId: textOrNull(row.reused_from_run_id),
		stage: String(row.stage),
		scopeKey: String(row.scope_key),
		chapterId: textOrNull(row.chapter_id),
		sceneId: textOrNull(row.scene_id),
		assetId: textOrNull(row.asset_id),
		promptId: String(row.prompt_id),
		promptVersion: Number(row.prompt_version),
		role: String(row.role),
		model: String(row.model),
		status: row.status as RunStatus,
		reason: textOrNull(row.reason),
		startedAt: Number(row.started_at),
		endedAt: typeof row.ended_at === 'number' ? row.ended_at : null,
		usage: usageOf(row.usage_json),
		unresolvedCount: Array.isArray(unresolved) ? unresolved.length : 0,
		unresolved,
		result: parseJson(row.result_json),
	}
}

function loadRuns(db: DatabaseSync, workId: string): RunRow[] {
	const rows = db
		.prepare(
			'SELECT * FROM agent_run WHERE work_id = ? ORDER BY started_at, run_id',
		)
		.all(workId) as SqlRow[]
	return rows.map(rowOf)
}

function flowStatusOf(run: RunRow): FlowStatus {
	switch (run.status) {
		case 'running':
			return 'running'
		case 'ok':
			return 'done'
		case 'partial':
		case 'escalated':
			return 'attention'
		case 'interrupted':
			return 'stopped'
	}
}

function usageSum(runs: readonly RunRow[]): AgentTraceUsage | null {
	let usage: AgentTraceUsage | null = null
	for (const run of runs) {
		if (!run.usage) continue
		usage ??= {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
		}
		usage.input += run.usage.input
		usage.output += run.usage.output
		usage.cacheRead += run.usage.cacheRead
		usage.cacheWrite += run.usage.cacheWrite
		usage.totalTokens += run.usage.totalTokens
	}
	return usage
}

function runActivity(run: RunRow): number {
	return Math.max(run.startedAt, run.endedAt ?? 0)
}

function statusRank(status: StepStatus): number {
	switch (status) {
		case 'running':
			return 0
		case 'attention':
			return 1
		case 'stopped':
			return 2
		case 'done':
			return 3
		case 'waiting':
			return 4
	}
}

function aggregateStatus(statuses: readonly FlowStatus[]): StepStatus {
	if (!statuses.length) return 'waiting'
	let best: StepStatus = 'done'
	for (const status of statuses)
		if (statusRank(status) < statusRank(best)) best = status
	return best
}

function emptySubject(): Subject {
	return {
		chapterId: null,
		sceneId: null,
		assetId: null,
		sessionId: null,
		names: [],
		sourcePath: null,
		ordinal: null,
	}
}

/* ------------------------------------------------------------------ */
/* Scope key parsing                                                   */
/* ------------------------------------------------------------------ */

function painterUnit(scopeKey: string): string | undefined {
	if (!scopeKey.startsWith('painter:')) return undefined
	const index = scopeKey.lastIndexOf(':')
	if (index <= 'painter:'.length) return undefined
	return scopeKey.slice('painter:'.length, index)
}

function auditUnit(
	scopeKey: string,
): { unit: string; round: number; index: number } | undefined {
	if (!scopeKey.startsWith('audit:')) return undefined
	const rest = scopeKey.slice('audit:'.length)
	const last = rest.lastIndexOf(':')
	if (last < 0) return undefined
	const second = rest.lastIndexOf(':', last - 1)
	if (second < 0) return undefined
	const round = Number(rest.slice(second + 1, last))
	const index = Number(rest.slice(last + 1))
	if (!Number.isInteger(round) || !Number.isInteger(index)) return undefined
	return { unit: rest.slice(0, second), round, index }
}

function drawUnit(run: RunRow): string | undefined {
	if (run.promptId === 'art.painter') return painterUnit(run.scopeKey)
	if (run.promptId === 'art.review-visual') return auditUnit(run.scopeKey)?.unit
	return undefined
}

function previewSegment(scopeKey: string): number | undefined {
	const match = /^preview:[^:]+:segment:(\d+)$/.exec(scopeKey)
	return match ? Number(match[1]) : undefined
}

/* ------------------------------------------------------------------ */
/* Items                                                               */
/* ------------------------------------------------------------------ */

function truncate(text: string, limit = 160): string {
	const flattened = text.replace(/\s+/g, ' ').trim()
	if (flattened.length <= limit) return flattened
	return `${flattened.slice(0, limit - 1)}…`
}

function stringField(value: unknown, key: string): string | undefined {
	if (!value || typeof value !== 'object') return undefined
	if (!(key in value)) return undefined
	const field = (value as Record<string, unknown>)[key]
	return typeof field === 'string' && field.length ? field : undefined
}

/**
 * The item excerpt: a short plain gist of what the unit produced or why it
 * stopped. Failed visual audits prefer their feedback; attention/stopped
 * runs prefer the run's own reason; otherwise the result's most legible
 * text field per operation.
 */
function excerptOf(runs: readonly RunRow[]): string | null {
	const latest = runs.at(-1)
	if (!latest) return null
	if (latest.promptId === 'art.review-visual') {
		const failing = [...runs].reverse().find((run) => {
			if (!run.result || typeof run.result !== 'object') return false
			if (!('failedChecks' in run.result)) return false
			const checks = run.result.failedChecks
			return Array.isArray(checks) && checks.length > 0
		})
		const feedback =
			failing !== undefined
				? stringField(failing.result, 'feedback')
				: undefined
		if (feedback) return truncate(feedback)
	}
	const failed = [...runs]
		.reverse()
		.find((run) => run.status === 'partial' || run.status === 'escalated')
	if (failed?.reason) return truncate(failed.reason)
	const result = latest.result
	const text =
		stringField(result, 'summary') ??
		stringField(result, 'reason') ??
		stringField(result, 'feedback') ??
		stringField(result, 'title') ??
		stringField(result, 'canonicalName') ??
		stringField(result, 'subject') ??
		stringField(result, 'description')
	if (text) return truncate(text)
	if (latest.unresolvedCount > 0 && Array.isArray(latest.unresolved)) {
		const first: unknown = latest.unresolved[0]
		if (first && typeof first === 'object' && 'reason' in first) {
			const reason = first.reason
			if (typeof reason === 'string' && reason.length) return truncate(reason)
		}
	}
	if (latest.reason) return truncate(latest.reason)
	return null
}

/**
 * Union of the runs' [startedAt, endedAt ?? now] intervals, overlaps merged.
 * Wall-clock end−start spans app restarts and idle gaps between attempts;
 * durations shown to the creator count the time models actually worked.
 */
function activeMsOf(runs: readonly RunRow[], now: number): number {
	const intervals = runs
		.map((run) => [run.startedAt, run.endedAt ?? now] as const)
		.filter(([start, end]) => end > start)
		.sort((a, b) => a[0] - b[0])
	let total = 0
	let currentStart: number | null = null
	let currentEnd = 0
	for (const [start, end] of intervals) {
		if (currentStart === null || start > currentEnd) {
			if (currentStart !== null) total += currentEnd - currentStart
			currentStart = start
			currentEnd = end
		} else if (end > currentEnd) {
			currentEnd = end
		}
	}
	if (currentStart !== null) total += currentEnd - currentStart
	return total
}

function buildItem(
	itemKey: string,
	stepId: StepId,
	runs: RunRow[],
	subject: Subject,
	thumbnail: string | null,
	now: number,
): Item {
	const ordered = [...runs].sort(
		(a, b) => a.startedAt - b.startedAt || a.runId.localeCompare(b.runId),
	)
	const latest = ordered.at(-1)
	if (!latest) throw new Error(`Empty item ${itemKey}`)
	// Draw items stay running while any of their runs runs — a round's
	// painter can still be painting after earlier audits already settled.
	const drawish = stepId === 'draw' || stepId === 'candidates'
	const status =
		drawish && ordered.some((run) => run.status === 'running')
			? 'running'
			: flowStatusOf(latest)
	return {
		itemKey,
		stepId,
		operation: latest.promptId,
		subject,
		status,
		startedAt: ordered[0].startedAt,
		endedAt:
			status === 'running'
				? null
				: Math.max(...ordered.map((run) => run.endedAt ?? 0)) || null,
		activeMs: activeMsOf(ordered, now),
		usage: usageSum(ordered),
		attempts: ordered.length,
		reused: latest.reusedFromRunId !== null,
		thumbnail,
		excerpt: excerptOf(ordered),
		runs: ordered,
		activityAt: Math.max(...ordered.map(runActivity)),
	}
}

function stepOf(
	id: StepId,
	items: Item[],
	totals: { done: number; total: number } | undefined,
	now: number,
): Step {
	const status = aggregateStatus(items.map((item) => item.status))
	const runs = items.flatMap((item) => item.runs)
	return {
		id,
		status,
		startedAt: items.length
			? Math.min(...items.map((item) => item.startedAt))
			: null,
		endedAt:
			status === 'running' || !items.length
				? null
				: Math.max(...items.map((item) => item.endedAt ?? 0)) || null,
		activeMs: activeMsOf(runs, now),
		done:
			totals?.done ?? items.filter((item) => item.status !== 'running').length,
		total: totals?.total ?? items.length,
		items,
	}
}

function assembleWorkflow(
	workflowKey: string,
	kind: Workflow['kind'],
	subject: Subject,
	attempt: number,
	steps: Step[],
	images: number,
	now: number,
): Workflow {
	const runs = steps.flatMap((step) => step.items.flatMap((item) => item.runs))
	const started = aggregateStatus(
		steps
			.filter((step) => step.status !== 'waiting')
			.flatMap((step) => step.items.map((item) => item.status)),
	)
	const status: FlowStatus = started === 'waiting' ? 'done' : started
	return {
		workflowKey,
		kind,
		subject,
		attempt,
		status,
		startedAt: runs.length ? Math.min(...runs.map((run) => run.startedAt)) : 0,
		endedAt:
			status === 'running' || !runs.length
				? null
				: Math.max(...runs.map((run) => run.endedAt ?? 0)) || null,
		activeMs: activeMsOf(runs, now),
		usage: usageSum(runs),
		images,
		runCount: runs.length,
		steps,
		activityAt: runs.length ? Math.max(...runs.map(runActivity)) : 0,
	}
}

/* ------------------------------------------------------------------ */
/* Preparation stage bookkeeping                                        */
/* ------------------------------------------------------------------ */

type PreparationStage = {
	id: string
	status: string
	done?: number
	total?: number
}

function loadPreparationStages(
	db: DatabaseSync,
	workId: string,
): PreparationStage[] {
	const row = db
		.prepare('SELECT stages FROM preparation_state WHERE work_id = ?')
		.get(workId) as { stages: string | null } | undefined
	const parsed: unknown = parseJson(row?.stages)
	return Array.isArray(parsed) ? (parsed as PreparationStage[]) : []
}

function stageCounters(
	stages: readonly PreparationStage[],
	id: string,
): { status: StepStatus; done: number; total: number } | undefined {
	const stage = stages.find((entry) => entry.id === id)
	if (!stage) return undefined
	const status: StepStatus =
		stage.status === 'running'
			? 'running'
			: stage.status === 'done'
				? 'done'
				: stage.status === 'failed'
					? 'attention'
					: stage.status === 'stopped'
						? 'stopped'
						: 'waiting'
	return {
		status,
		done: typeof stage.done === 'number' ? stage.done : 0,
		total: typeof stage.total === 'number' ? stage.total : 0,
	}
}

const preparationStepOrder: readonly StepId[] = [
	'preview',
	'synthesis',
	'screening',
	'candidates',
]
const chapterStepOrder: readonly StepId[] = ['write', 'review', 'stage', 'draw']

/**
 * Candidate draws (preparation) paint either `visual-N` main visuals or
 * `<new-entity>/<costume>/<candidate>` costume candidates — the asset id
 * segments carry the synthesis-generated entity ids, never a registry
 * chapter asset.
 */
function isCandidateUnit(unit: string): boolean {
	if (/^visual-\d+$/.test(unit)) return true
	const parts = unit.split('/')
	return parts.length === 3 && /^new-/.test(parts[0])
}

function isDrawRun(run: RunRow): boolean {
	return (
		run.stage === 'draw' &&
		(run.promptId === 'art.painter' || run.promptId === 'art.review-visual')
	)
}

function drawItems(
	runs: RunRow[],
	stepId: StepId,
	subjectFor: (unit: string) => Subject,
	now: number,
): Item[] {
	const byUnit = new Map<string, RunRow[]>()
	for (const run of runs) {
		const unit = drawUnit(run)
		if (unit === undefined) continue
		const list = byUnit.get(unit) ?? []
		list.push(run)
		byUnit.set(unit, list)
	}
	return [...byUnit.entries()].map(([unit, unitRuns]) =>
		buildItem(`draw:${unit}`, stepId, unitRuns, subjectFor(unit), null, now),
	)
}

/** Rendered round candidates of the draw units, counted in one SQL pass. */
function countTraceImages(
	db: DatabaseSync,
	workId: string,
	runs: readonly RunRow[],
): number {
	const units = new Set<string>()
	for (const run of runs) {
		const unit = drawUnit(run)
		if (unit !== undefined) units.add(unit)
	}
	if (!units.size) return 0
	const clause = [...units]
		.map(() => "scope_key LIKE 'audit:' || ? || ':%'")
		.join(' OR ')
	const row = db
		.prepare(
			`SELECT COUNT(*) AS count FROM trace_image WHERE work_id = ? AND (${clause})`,
		)
		.get(workId, ...units) as { count: number }
	return row.count
}

/* ------------------------------------------------------------------ */
/* Grouping                                                            */
/* ------------------------------------------------------------------ */

function projectRuns(
	db: DatabaseSync,
	workId: string,
	names: NameResolution,
	assetChapters: ReadonlyMap<string, string>,
): Workflow[] {
	// One consistent instant per projection read: the running runs' open
	// intervals count to this `now` at item, step and workflow level alike,
	// so their unioned activeMs agree exactly instead of drifting apart by
	// the millisecond boundary separate Date.now() reads can straddle.
	const now = Date.now()
	const runs = loadRuns(db, workId)
	const preparationStages = loadPreparationStages(db, workId)

	const preparationRuns: RunRow[] = []
	const chapterRuns = new Map<string, RunRow[]>()
	const drawRuns: RunRow[] = []
	const agentGroups = new Map<string, RunRow[]>()
	const otherRuns: RunRow[] = []

	for (const run of runs) {
		if (isDrawRun(run)) {
			drawRuns.push(run)
			continue
		}
		if (
			run.stage === 'preview' ||
			run.stage === 'synthesis' ||
			run.stage === 'import-screening' ||
			run.stage === 'import-illustration-crops'
		) {
			preparationRuns.push(run)
			continue
		}
		if (
			(run.stage === 'write' ||
				run.stage === 'review' ||
				run.stage === 'stage') &&
			run.chapterId !== null
		) {
			const list = chapterRuns.get(run.workflowId) ?? []
			list.push(run)
			chapterRuns.set(run.workflowId, list)
			continue
		}
		if (run.stage === 'chat') {
			const list = agentGroups.get(run.workflowId) ?? []
			list.push(run)
			agentGroups.set(run.workflowId, list)
			continue
		}
		otherRuns.push(run)
	}

	const workflows: Workflow[] = []

	/* ---- preparation ---- */
	const candidateRuns: RunRow[] = []
	const remainingDrawRuns: RunRow[] = []
	for (const run of drawRuns) {
		const unit = drawUnit(run)
		if (unit !== undefined && isCandidateUnit(unit) && run.chapterId === null)
			candidateRuns.push(run)
		else remainingDrawRuns.push(run)
	}

	if (preparationRuns.length || candidateRuns.length) {
		const empty = (): Item[] => []
		const items: Record<StepId, Item[]> = {
			preview: empty(),
			synthesis: empty(),
			screening: empty(),
			candidates: empty(),
			write: empty(),
			review: empty(),
			stage: empty(),
			draw: empty(),
			agent: empty(),
			subagent: empty(),
		}
		// Preview: one item per chapter segment, digests one item each.
		const previewGroups = new Map<string, RunRow[]>()
		for (const run of preparationRuns.filter(
			(run) => run.stage === 'preview',
		)) {
			const segment = previewSegment(run.scopeKey)
			const key =
				segment !== undefined && run.chapterId !== null
					? `preview:${run.chapterId}:${segment}`
					: `digest:${run.scopeKey.replace(/^preview-digest:/, '')}`
			const list = previewGroups.get(key) ?? []
			list.push(run)
			previewGroups.set(key, list)
		}
		for (const [key, group] of previewGroups) {
			const segment = previewSegment(group[0].scopeKey)
			items.preview.push(
				buildItem(
					key,
					'preview',
					group,
					{
						...emptySubject(),
						chapterId: group[0].chapterId,
						ordinal: segment !== undefined ? segment + 1 : null,
					},
					null,
					now,
				),
			)
		}
		// Synthesis: entity cards and disambiguations one per entity,
		// importance one per batch, arcs one item per volume.
		const synthesisGroups = new Map<
			string,
			{ runs: RunRow[]; entityId: string | null; ordinal: number | null }
		>()
		for (const run of preparationRuns.filter(
			(run) => run.stage === 'synthesis',
		)) {
			const entityMatch =
				/^synthesis-(?:entity-card|disambiguate):([^:]+):(.+)$/.exec(
					run.scopeKey,
				)
			const importanceMatch = /^synthesis-importance:[^:]+:(\d+)$/.exec(
				run.scopeKey,
			)
			let key: string
			let entityId: string | null = null
			let ordinal: number | null = null
			if (entityMatch) {
				entityId = entityMatch[2]
				key = `synthesis:${entityId}`
			} else if (importanceMatch) {
				key = `synthesis:importance:${importanceMatch[1]}`
				ordinal = Number(importanceMatch[1]) + 1
			} else {
				key = `synthesis:${run.scopeKey.replace(/^synthesis-/, '').replace(/:.+$/, '')}:${run.scopeKey.replace(/^synthesis-[^:]+:/, '')}`
			}
			const group = synthesisGroups.get(key) ?? {
				runs: [],
				entityId,
				ordinal,
			}
			group.runs.push(run)
			synthesisGroups.set(key, group)
		}
		for (const [key, group] of synthesisGroups) {
			const subject = emptySubject()
			if (group.entityId !== null) {
				// Synthesis-phase entity ids (`new-character-x…`) leave the bible
				// at confirm, so the bible lookup only hits mid-preparation. The
				// results themselves carry the resolved name: entity-card `name`,
				// disambiguate `canonicalName` — scan every run in the group
				// since the two ops share one item and either may hold it.
				const resolved =
					names.entityName(group.entityId) ??
					group.runs
						.map(
							(run) =>
								stringField(run.result, 'name') ??
								stringField(run.result, 'canonicalName'),
						)
						.find((name) => name !== undefined)
				if (resolved) subject.names = [resolved]
			}
			subject.ordinal = group.ordinal
			items.synthesis.push(
				buildItem(key, 'synthesis', group.runs, subject, null, now),
			)
		}
		// Screening: one item per source illustration.
		const screeningGroups = new Map<string, RunRow[]>()
		for (const run of preparationRuns.filter(
			(run) => run.stage === 'import-screening',
		)) {
			const path = run.scopeKey.replace(/^import-screening:/, '')
			const list = screeningGroups.get(path) ?? []
			list.push(run)
			screeningGroups.set(path, list)
		}
		for (const [path, group] of screeningGroups) {
			const latest = group.at(-1) ?? group[0]
			const characterId = stringField(latest.result, 'characterId')
			const subject = { ...emptySubject(), sourcePath: path }
			if (characterId) {
				const resolved = names.entityName(characterId)
				if (resolved) subject.names = [resolved]
			}
			items.screening.push(
				buildItem(`screening:${path}`, 'screening', group, subject, null, now),
			)
		}
		// Illustration crops: one item per cropped source, sharing the
		// screening step (the crop pass boxes characters on the very images
		// screening selected). The scope key carries the stable illustration
		// id — EPUB imports `illustration-N`, creator uploads their
		// project-relative path — which `cropSourceImage` resolves to the
		// stored PNG so the item detail can draw the boxes on the real image.
		const cropGroups = new Map<string, RunRow[]>()
		for (const run of preparationRuns.filter(
			(run) => run.stage === 'import-illustration-crops',
		)) {
			const id = run.scopeKey.replace(/^import-illustration-crops:/, '')
			const list = cropGroups.get(id) ?? []
			list.push(run)
			cropGroups.set(id, list)
		}
		for (const [id, group] of cropGroups) {
			const subject = { ...emptySubject(), sourcePath: id }
			// The wire result lists every recognized character id; resolve the
			// ones the committed bible still names, then the file basename as
			// the honest fallback when nothing matched.
			const recognized = new Set<string>()
			for (const run of group) {
				const characters =
					run.result &&
					typeof run.result === 'object' &&
					'characters' in run.result &&
					Array.isArray(run.result.characters)
						? run.result.characters
						: []
				for (const entry of characters) {
					const characterId =
						entry &&
						typeof entry === 'object' &&
						'characterId' in entry &&
						typeof entry.characterId === 'string'
							? entry.characterId
							: undefined
					const resolved =
						characterId !== undefined
							? names.entityName(characterId)
							: undefined
					if (resolved) recognized.add(resolved)
				}
			}
			if (recognized.size) subject.names = [...recognized]
			else {
				const file = id.split('/').pop()
				if (file) subject.names = [file]
			}
			items.screening.push(
				buildItem(`crop:${id}`, 'screening', group, subject, null, now),
			)
		}
		// Candidates: one draw item per candidate unit.
		items.candidates.push(
			...drawItems(
				candidateRuns,
				'candidates',
				(unit) => {
					const subject = emptySubject()
					subject.assetId = unit
					const visual = /^visual-(\d+)$/.exec(unit)
					if (visual) {
						subject.ordinal = Number(visual[1])
						return subject
					}
					subject.names = names.assetNames(unit)
					const index = /costume-(\d+)$/.exec(unit)
					if (index) subject.ordinal = Number(index[1])
					return subject
				},
				now,
			),
		)
		const steps: Step[] = preparationStepOrder.map((id) => {
			const here = items[id].sort((a, b) => a.startedAt - b.startedAt)
			const counters = stageCounters(preparationStages, id)
			const step = stepOf(id, here, undefined, now)
			if (!counters) return step
			if (counters.total > 0) {
				step.done = counters.done
				step.total = counters.total
			}
			// The state machine is authoritative for stage outcomes when the
			// journal and it disagree: a stopped/failed preparation keeps
			// settled-looking journal rows whose runs were interrupted and
			// superseded, while a running stage with only-cache-hit rows reads
			// as running, not done.
			if (step.status === 'waiting') step.status = counters.status
			else if (counters.status === 'running' && step.status === 'done')
				step.status = 'running'
			else if (
				(counters.status === 'attention' || counters.status === 'stopped') &&
				step.status === 'done'
			)
				step.status = counters.status
			return step
		})
		workflows.push(
			assembleWorkflow(
				'preparation',
				'preparation',
				emptySubject(),
				1,
				steps,
				countTraceImages(db, workId, candidateRuns),
				now,
			),
		)
	}

	/* ---- chapter attempts ---- */
	type Attempt = {
		workflowId: string
		chapterId: string
		startedAt: number
		end: number
		attempt: number
	}
	const ordered = [...chapterRuns.entries()]
		.map(([workflowId, group]) => ({
			workflowId,
			chapterId: group[0].chapterId ?? '',
			startedAt: Math.min(...group.map((run) => run.startedAt)),
		}))
		.sort((a, b) => a.startedAt - b.startedAt)
	const attempts: Attempt[] = ordered.map((entry, index) => ({
		...entry,
		end: ordered[index + 1]?.startedAt ?? Number.POSITIVE_INFINITY,
		attempt: 0,
	}))
	const chapterCounters = new Map<string, number>()
	for (const attempt of attempts) {
		const count = (chapterCounters.get(attempt.chapterId) ?? 0) + 1
		chapterCounters.set(attempt.chapterId, count)
		attempt.attempt = count
	}
	// Draws of registry assets join the attempt whose window contains them
	// (window: this attempt's start until the next attempt's start).
	const chapterDraws = new Map<string, RunRow[]>()
	const nonChapterDraws: RunRow[] = []
	for (const run of remainingDrawRuns) {
		const unit = drawUnit(run)
		const assetId = run.assetId ?? unit
		const chapterId =
			run.chapterId ??
			(assetId !== undefined ? assetChapters.get(assetId) : undefined)
		const windowed =
			chapterId !== undefined
				? attempts.find(
						(attempt) =>
							attempt.chapterId === chapterId &&
							run.startedAt >= attempt.startedAt &&
							run.startedAt < attempt.end,
					)
				: undefined
		if (windowed) {
			const list = chapterDraws.get(windowed.workflowId) ?? []
			list.push(run)
			chapterDraws.set(windowed.workflowId, list)
		} else nonChapterDraws.push(run)
	}
	for (const attempt of attempts) {
		const group = chapterRuns.get(attempt.workflowId) ?? []
		const writeGroups = new Map<string, RunRow[]>()
		for (const run of group.filter((run) => run.stage === 'write')) {
			let key: string
			if (run.promptId === 'writing.chapter-plan')
				key = `write:${run.chapterId}:plan`
			else if (run.sceneId !== null) key = `write:${run.sceneId}`
			else if (run.promptId === 'ledger.update')
				key = `write:${run.chapterId}:ledger`
			else key = `write:${run.scopeKey}`
			const list = writeGroups.get(key) ?? []
			list.push(run)
			writeGroups.set(key, list)
		}
		const writeItems = [...writeGroups.entries()].map(([key, itemRuns]) =>
			buildItem(
				key,
				'write',
				itemRuns,
				{
					...emptySubject(),
					chapterId: itemRuns[0].chapterId,
					sceneId: itemRuns[0].sceneId,
				},
				null,
				now,
			),
		)
		const laneItems = (stage: 'review' | 'stage'): Item[] => {
			const groups = new Map<string, RunRow[]>()
			for (const run of group.filter((run) => run.stage === stage)) {
				const key = run.sceneId
					? `${stage}:${run.sceneId}`
					: `${stage}:${run.chapterId}:chapter`
				const list = groups.get(key) ?? []
				list.push(run)
				groups.set(key, list)
			}
			return [...groups.entries()].map(([key, itemRuns]) =>
				buildItem(
					key,
					stage,
					itemRuns,
					{
						...emptySubject(),
						chapterId: itemRuns[0].chapterId,
						sceneId: itemRuns[0].sceneId,
					},
					null,
					now,
				),
			)
		}
		const draws = chapterDraws.get(attempt.workflowId) ?? []
		const steps = chapterStepOrder.map((id) => {
			const items =
				id === 'write'
					? writeItems
					: id === 'review'
						? laneItems('review')
						: id === 'stage'
							? laneItems('stage')
							: drawItems(
									draws,
									'draw',
									(unit) => ({
										...emptySubject(),
										chapterId: attempt.chapterId,
										assetId: unit,
										names: names.assetNames(unit),
									}),
									now,
								)
			return stepOf(
				id,
				items.sort((a, b) => a.startedAt - b.startedAt),
				undefined,
				now,
			)
		})
		workflows.push(
			assembleWorkflow(
				`chapter:${attempt.chapterId}:${attempt.workflowId}`,
				'chapter',
				{ ...emptySubject(), chapterId: attempt.chapterId },
				attempt.attempt,
				steps,
				countTraceImages(db, workId, draws),
				now,
			),
		)
	}

	/* ---- agent turns ---- */
	for (const [workflowId, group] of agentGroups) {
		const sessionOf = (run: RunRow): string | null =>
			/^chat-main:([^:]+):/.exec(run.scopeKey)?.[1] ??
			/^chat-title:([^:]+)$/.exec(run.scopeKey)?.[1] ??
			/^chat-compaction:([^:]+)$/.exec(run.scopeKey)?.[1] ??
			null
		const agentItems: Item[] = []
		const subagentItems: Item[] = []
		for (const run of group) {
			const subject = {
				...emptySubject(),
				chapterId: run.chapterId,
				sceneId: run.sceneId,
				sessionId: sessionOf(run),
			}
			if (run.parentRunId !== null)
				subagentItems.push(
					buildItem(
						`subagent:${run.runId}`,
						'subagent',
						[run],
						subject,
						null,
						now,
					),
				)
			else
				agentItems.push(
					buildItem(`agent:${run.runId}`, 'agent', [run], subject, null, now),
				)
		}
		const steps: Step[] = [
			stepOf(
				'agent',
				agentItems.sort((a, b) => a.startedAt - b.startedAt),
				undefined,
				now,
			),
			stepOf(
				'subagent',
				subagentItems.sort((a, b) => a.startedAt - b.startedAt),
				undefined,
				now,
			),
		].filter((step) => step.items.length > 0)
		workflows.push(
			assembleWorkflow(
				`agent:${workflowId}`,
				'agent',
				{
					...emptySubject(),
					chapterId: group[0].chapterId,
					sceneId: group[0].sceneId,
					sessionId:
						agentItems[0]?.subject.sessionId ??
						subagentItems[0]?.subject.sessionId ??
						null,
				},
				1,
				steps,
				0,
				now,
			),
		)
	}

	/* ---- redraws ---- */
	// Modern rows share one withAgentWorkflow id per creator request; legacy
	// rows (workflow_id == run_id) re-group per asset: painter + audit runs
	// less than 10 minutes apart chain into one redraw execution.
	const legacyGapMs = 10 * 60 * 1000
	const separator = '\x00'
	const redrawGroups = new Map<string, RunRow[]>()
	const legacyByUnit = new Map<string, RunRow[]>()
	for (const run of nonChapterDraws) {
		const unit = drawUnit(run) ?? run.assetId ?? run.scopeKey
		if (run.workflowId === run.runId) {
			const list = legacyByUnit.get(unit) ?? []
			list.push(run)
			legacyByUnit.set(unit, list)
		} else {
			const key = `${unit}${separator}${run.workflowId}`
			const list = redrawGroups.get(key) ?? []
			list.push(run)
			redrawGroups.set(key, list)
		}
	}
	for (const [unit, unitRuns] of legacyByUnit) {
		const sorted = [...unitRuns].sort((a, b) => a.startedAt - b.startedAt)
		let current: RunRow[] = []
		let windowEnd = Number.NEGATIVE_INFINITY
		let epoch = 0
		const flush = () => {
			if (!current.length) return
			redrawGroups.set(`${unit}${separator}legacy-${epoch++}`, current)
			current = []
		}
		for (const run of sorted) {
			if (run.startedAt > windowEnd) flush()
			windowEnd = Math.max(windowEnd, run.startedAt + legacyGapMs)
			current.push(run)
		}
		flush()
	}
	for (const [key, group] of redrawGroups) {
		const splitAt = key.lastIndexOf(separator)
		const unit = key.slice(0, splitAt)
		const workflowId = key.slice(splitAt + 1)
		const items = drawItems(
			group,
			'draw',
			(drawnUnit) => ({
				...emptySubject(),
				assetId: drawnUnit,
				names: names.assetNames(drawnUnit),
			}),
			now,
		)
		const steps: Step[] = [
			stepOf(
				'draw',
				items.sort((a, b) => a.startedAt - b.startedAt),
				undefined,
				now,
			),
		]
		workflows.push(
			assembleWorkflow(
				`redraw:${unit}:${workflowId}`,
				'redraw',
				{
					...emptySubject(),
					chapterId:
						group.find((run) => run.chapterId !== null)?.chapterId ?? null,
					assetId: unit,
					names: names.assetNames(unit),
				},
				1,
				steps,
				countTraceImages(db, workId, group),
				now,
			),
		)
	}

	/* ---- everything else: never drop a run silently ---- */
	for (const run of otherRuns) {
		workflows.push(
			assembleWorkflow(
				`agent:${run.workflowId}`,
				'agent',
				emptySubject(),
				1,
				[
					stepOf(
						'agent',
						[
							buildItem(
								`other:${run.runId}`,
								'agent',
								[run],
								emptySubject(),
								null,
								now,
							),
						],
						undefined,
						now,
					),
				],
				0,
				now,
			),
		)
	}

	return workflows
}

/* ------------------------------------------------------------------ */
/* Names                                                               */
/* ------------------------------------------------------------------ */

async function resolveNames(project: Project): Promise<NameResolution> {
	let characterNames = new Map<string, string>()
	let costumeNames = new Map<string, string>()
	let locationNames = new Map<string, string>()
	try {
		const bible = await readCommittedBible(project)
		// Confirmed revisions win over candidate ones: the committed bible
		// carries both while a conflict awaits the creator, and the confirmed
		// entry is the name production actually used.
		const prefer = (
			entries: readonly { id: string; name: string; status?: string }[],
		): Map<string, string> => {
			const resolved = new Map<string, string>()
			for (const entry of entries) {
				if (!resolved.has(entry.id) || entry.status === 'confirmed')
					resolved.set(entry.id, entry.name)
			}
			return resolved
		}
		characterNames = prefer(bible.character)
		locationNames = prefer(bible.location)
		costumeNames = new Map(
			bible.character.flatMap((character) =>
				(character.costumes ?? []).map((costume) => [
					`${character.id}/${costume.id}`,
					costume.description,
				]),
			),
		)
	} catch {
		// A work without any synthesis yet (mid-import) resolves no names.
	}
	return {
		assetNames(assetId) {
			const parts = assetId.split('/')
			const resolved: string[] = []
			const character = characterNames.get(parts[0])
			if (character) resolved.push(character)
			else {
				const location = locationNames.get(parts[0])
				if (location) resolved.push(location)
			}
			if (parts.length >= 2) {
				const costume = costumeNames.get(`${parts[0]}/${parts[1]}`)
				if (costume) resolved.push(costume)
			}
			return resolved
		},
		entityName(entityId) {
			return characterNames.get(entityId) ?? locationNames.get(entityId)
		},
	}
}

function loadAssetChapters(
	db: DatabaseSync,
	workId: string,
): Map<string, string> {
	const rows = db
		.prepare(
			'SELECT asset_key, chapter_id FROM asset WHERE work_id = ? AND chapter_id IS NOT NULL',
		)
		.all(workId) as { asset_key: string; chapter_id: string }[]
	return new Map(rows.map((row) => [row.asset_key, row.chapter_id]))
}

/* ------------------------------------------------------------------ */
/* Serialization                                                       */
/* ------------------------------------------------------------------ */

function usageJson(usage: AgentTraceUsage | null) {
	if (!usage) return null
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
	}
}

function subjectJson(subject: Subject) {
	return {
		chapterId: subject.chapterId,
		sceneId: subject.sceneId,
		assetId: subject.assetId,
		sessionId: subject.sessionId,
		names: subject.names,
		sourcePath: subject.sourcePath,
		ordinal: subject.ordinal,
	}
}

function itemJson(item: Item) {
	return {
		itemKey: item.itemKey,
		operation: item.operation,
		subject: subjectJson(item.subject),
		status: item.status,
		startedAt: item.startedAt,
		endedAt: item.endedAt,
		activeMs: item.activeMs,
		usage: usageJson(item.usage),
		attempts: item.attempts,
		reused: item.reused,
		thumbnail: item.thumbnail,
		excerpt: item.excerpt,
	}
}

function summaryJson(workflow: Workflow) {
	return {
		workflowKey: workflow.workflowKey,
		activeMs: workflow.activeMs,
		kind: workflow.kind,
		subject: subjectJson(workflow.subject),
		attempt: workflow.attempt,
		status: workflow.status,
		startedAt: workflow.startedAt,
		endedAt: workflow.endedAt,
		usage: usageJson(workflow.usage),
		images: workflow.images,
		runCount: workflow.runCount,
		steps: workflow.steps.map((step) => ({
			id: step.id,
			status: step.status,
			done: step.done,
			total: step.total,
		})),
	}
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

function encodeCursor(workflow: Workflow): string {
	return Buffer.from(
		JSON.stringify([
			workflow.status === 'running' ? 0 : 1,
			workflow.activityAt,
			workflow.workflowKey,
		]),
	).toString('base64url')
}

function decodeCursor(cursor: string): [number, number, string] | undefined {
	try {
		const parsed: unknown = JSON.parse(
			Buffer.from(cursor, 'base64url').toString(),
		)
		if (
			Array.isArray(parsed) &&
			typeof parsed[0] === 'number' &&
			typeof parsed[1] === 'number' &&
			typeof parsed[2] === 'string'
		)
			return [parsed[0], parsed[1], parsed[2]]
	} catch {
		// A broken cursor restarts from the first page.
	}
	return undefined
}

function sortWorkflows(workflows: Workflow[]): Workflow[] {
	return [...workflows].sort((a, b) => {
		const runningA = a.status === 'running' ? 0 : 1
		const runningB = b.status === 'running' ? 0 : 1
		if (runningA !== runningB) return runningA - runningB
		if (a.activityAt !== b.activityAt) return b.activityAt - a.activityAt
		return a.workflowKey.localeCompare(b.workflowKey)
	})
}

async function loadProjection(
	project: Project,
	workId: string,
): Promise<Workflow[]> {
	const db = project.database
	const names = await resolveNames(project)
	return projectRuns(db, workId, names, loadAssetChapters(db, workId))
}

export async function listWorkflowsCommand(
	project: Project,
	input: CommandInput<'agentTrace.workflows'>,
): Promise<CommandOutput<'agentTrace.workflows'>> {
	let filtered = await loadProjection(project, input.workId)
	if (input.kind !== undefined)
		filtered = filtered.filter((workflow) => workflow.kind === input.kind)
	if (input.chapterId !== undefined)
		filtered = filtered.filter(
			(workflow) => workflow.subject.chapterId === input.chapterId,
		)
	if (input.status !== undefined)
		filtered = filtered.filter((workflow) => workflow.status === input.status)
	const sorted = sortWorkflows(filtered)
	const limit = input.limit ?? 30
	let start = 0
	if (input.cursor !== undefined) {
		const cursor = decodeCursor(input.cursor)
		if (cursor) {
			const index = sorted.findIndex((workflow) => {
				const rank = workflow.status === 'running' ? 0 : 1
				return (
					rank > cursor[0] ||
					(rank === cursor[0] && workflow.activityAt < cursor[1]) ||
					(rank === cursor[0] &&
						workflow.activityAt === cursor[1] &&
						workflow.workflowKey > cursor[2])
				)
			})
			start = index === -1 ? sorted.length : index
		}
	}
	const page = sorted.slice(start, start + limit)
	const last = page.at(-1)
	const hasMore = start + limit < sorted.length
	return {
		workflows: page.map(summaryJson),
		...(hasMore && last ? { cursor: encodeCursor(last) } : {}),
	}
}

export async function readWorkflowCommand(
	project: Project,
	cacheDir: string,
	input: CommandInput<'agentTrace.workflow'>,
): Promise<CommandOutput<'agentTrace.workflow'>> {
	const all = await loadProjection(project, input.workId)
	const workflow = all.find((entry) => entry.workflowKey === input.workflowKey)
	if (!workflow) return { found: false as const }
	return {
		found: true as const,
		summary: summaryJson(workflow),
		steps: await Promise.all(
			workflow.steps.map(async (step) => ({
				id: step.id,
				status: step.status,
				startedAt: step.startedAt,
				endedAt: step.endedAt,
				activeMs: step.activeMs,
				done: step.done,
				total: step.total,
				items: await Promise.all(
					step.items.map(async (item) => {
						// Draw items without a persisted round image still have their
						// winner on disk — the thumbnail is the current file, copied
						// content-addressed once and reused afterwards; screening
						// items thumbnail the source illustration. Only those steps
						// pay the probe; everything else stays null cheaply.
						let thumbnail = item.thumbnail
						if (thumbnail === null) {
							if (item.stepId === 'draw' || item.stepId === 'candidates')
								thumbnail = await currentImageOf(
									project,
									cacheDir,
									item.itemKey.replace(/^draw:/, ''),
								)
							else if (item.stepId === 'screening')
								thumbnail = await screeningItemSourceImage(
									project,
									cacheDir,
									item,
								)
						}
						return { ...itemJson(item), thumbnail }
					}),
				),
			})),
		),
	}
}

/* ---- item detail ---- */

function auditJson(result: unknown): VisualAuditShape | null {
	if (!result || typeof result !== 'object') return null
	const scores = [
		'identity',
		'anchors',
		'description',
		'style',
		'artifacts',
	].flatMap((check) => {
		if (!(check in result)) return []
		const score = (result as Record<string, unknown>)[check]
		return typeof score === 'number' ? [{ check, score }] : []
	})
	const failedRaw =
		'failedChecks' in result
			? (result as Record<string, unknown>).failedChecks
			: []
	const failedChecks = Array.isArray(failedRaw)
		? failedRaw.filter((check): check is string => typeof check === 'string')
		: []
	return {
		passed: failedChecks.length === 0,
		scores,
		failedChecks,
		feedback: stringField(result, 'feedback') ?? '',
	}
}

async function cacheExists(
	cacheDir: string,
	cachePath: string,
): Promise<boolean> {
	try {
		await access(join(cacheDir, cachePath), constants.F_OK)
		return true
	} catch {
		return false
	}
}

function runDetailJson(db: DatabaseSync, run: RunRow) {
	return {
		summary: {
			runId: run.runId,
			parentRunId: run.parentRunId,
			workflowId: run.workflowId,
			reusedFromRunId: run.reusedFromRunId,
			stage: run.stage,
			scopeKey: run.scopeKey,
			chapterId: run.chapterId,
			sceneId: run.sceneId,
			assetId: run.assetId,
			promptId: run.promptId,
			promptVersion: run.promptVersion,
			role: run.role,
			model: run.model,
			status: run.status,
			reason: run.reason,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			usage: usageJson(run.usage),
			unresolvedCount: run.unresolvedCount,
		},
		stats: agentRunStats(db, run.runId),
		events: listAgentEvents(db, run.runId, { detail: 'full' }).map((event) => ({
			seq: event.seq,
			kind: event.kind,
			at: event.at,
			payload: event.payload,
		})),
		...(run.result !== undefined ? { result: run.result } : {}),
		...(run.unresolved !== undefined ? { unresolved: run.unresolved } : {}),
	}
}

/**
 * archivePath → extraction index of the source document's illustrations,
 * memoized per project. Re-extracting the epub/docx parses the whole book
 * (~80 ms on the real project), so one workflow detail view must not pay it
 * per screening item — the map rebuilds only when the original file changes
 * (mtime+size fingerprint), matching the wizard's own recovery assumption
 * that `source/original.*` is immutable once imported.
 */
const screeningMappings = new Map<
	string,
	{ fingerprint: string; indices: Map<string, number> }
>()

async function screeningMapping(
	project: Project,
): Promise<Map<string, number> | null> {
	for (const format of ['epub', 'docx'] as const) {
		const original = `source/original.${format}`
		let stats: { mtimeMs: bigint; size: bigint }
		try {
			stats = await project.statFile(original)
		} catch {
			continue
		}
		const fingerprint = `${original}:${stats.mtimeMs}:${stats.size}`
		const cached = screeningMappings.get(project.root)
		if (cached?.fingerprint === fingerprint) return cached.indices
		try {
			const bytes = await project.readFile(original)
			const extraction = await extractEpub(new Uint8Array(bytes))
			const indices = new Map<string, number>()
			extraction.book.illustrations.forEach((location, index) => {
				indices.set(location.archivePath, index)
			})
			screeningMappings.set(project.root, { fingerprint, indices })
			return indices
		} catch {
			return null
		}
	}
	return null
}

/**
 * Resolve the project file of a screening source illustration. The
 * screening scope key carries the EPUB archive path; the imported PNG lives
 * at `source/imports/illustrations/illustration-<N>.png` in extraction
 * order.
 */
async function screeningSourcePath(
	project: Project,
	archivePath: string,
): Promise<string | null> {
	const indices = await screeningMapping(project)
	if (indices === null) return null
	const index = indices.get(archivePath)
	if (index === undefined) return null
	const candidate = `source/imports/illustrations/illustration-${index + 1}.png`
	try {
		await project.statFile(candidate)
		return candidate
	} catch {
		return null
	}
}

/**
 * The content-addressed cache copy of a screening source illustration,
 * shared with the production snapshot's addressing (`production/<sha256>`).
 */
async function screeningSourceImage(
	project: Project,
	cacheDir: string,
	archivePath: string,
): Promise<string | null> {
	const sourcePath = await screeningSourcePath(project, archivePath)
	if (sourcePath === null) return null
	try {
		return await cacheProductionFile({ cacheDir }, project, sourcePath)
	} catch {
		return null
	}
}

/**
 * The project file of a crop item's source illustration. The crop scope key
 * is the stable illustration id: EPUB imports keep
 * `source/imports/illustrations/<id>.png` and creator uploads carry their
 * own project-relative path as id. The persisted crop index records the
 * exact stored path (`illustrations[].cachePath`) — it is authoritative;
 * the direct probes cover items cropped before the index existed or whose
 * index write was lost.
 */
async function cropSourcePath(
	project: Project,
	illustrationId: string,
): Promise<string | null> {
	const indexed = (
		await readIllustrationCropIndex(project)
	)?.illustrations.find((entry) => entry.id === illustrationId)
	const candidates = [
		indexed?.cachePath,
		`source/imports/illustrations/${illustrationId}.png`,
		// Upload ids are already project-relative paths.
		illustrationId.startsWith('source/') ? illustrationId : undefined,
	]
	for (const candidate of candidates) {
		if (candidate === undefined) continue
		try {
			await project.statFile(candidate)
			return candidate
		} catch {
			// 文件已不在盘上：尝试下一个候选路径。
		}
	}
	return null
}

/**
 * The content-addressed cache copy of a crop item's source illustration —
 * the image the Runs UI overlays the model's crop boxes on.
 */
async function cropSourceImage(
	project: Project,
	cacheDir: string,
	illustrationId: string,
): Promise<string | null> {
	const sourcePath = await cropSourcePath(project, illustrationId)
	if (sourcePath === null) return null
	try {
		return await cacheProductionFile({ cacheDir }, project, sourcePath)
	} catch {
		return null
	}
}

/**
 * Screening-step items thumbnail the source illustration of both runs that
 * produced it: screening verdicts resolve through the EPUB archive path,
 * crop passes through the stable illustration id. `subject.sourcePath`
 * stores whichever key the item's runs used.
 */
async function screeningItemSourceImage(
	project: Project,
	cacheDir: string,
	item: Item,
): Promise<string | null> {
	if (item.subject.sourcePath === null) return null
	if (item.runs.some((run) => run.stage === 'import-illustration-crops'))
		return await cropSourceImage(project, cacheDir, item.subject.sourcePath)
	return await screeningSourceImage(project, cacheDir, item.subject.sourcePath)
}

/**
 * Scope prefixes a candidate/asset file can live under, most ownership first:
 * series root, then every volume dir (preparation writes candidates next to
 * the style owner's bible; the common single-volume import is series-level).
 */
async function scopePrefixes(project: Project): Promise<string[]> {
	const prefixes = ['']
	try {
		const series = await project.read(projectFiles.series)
		for (const volumeId of series.volumeIds)
			prefixes.push(`volumes/${volumeId}/`)
	} catch {
		// A series.json read failure leaves the series-level probe only.
	}
	return prefixes
}

/**
 * The project-relative path of a candidate unit's current file, or null when
 * no round survived to disk. Costume units are
 * `<character>/<costume>/<candidate>`; `costume-epub` files carry the
 * illustration hash (`costume-epub-<hash>.webp`), so they resolve by prefix.
 */
async function candidateFile(
	project: Project,
	unit: string,
): Promise<string | null> {
	const visual = /^visual-\d+$/.test(unit)
	const exact = visual ? `candidates/style/${unit}.webp` : null
	for (const prefix of await scopePrefixes(project)) {
		if (exact !== null) {
			try {
				await project.statFile(prefix + exact)
				return prefix + exact
			} catch {
				continue
			}
		}
		// Costume candidates: `<…>/<candidate>.webp` directly, or the
		// hash-suffixed reference-illustration file `costume-epub-<hash>.webp`.
		const parts = unit.split('/')
		if (parts.length === 3) {
			const directory = `${prefix}candidates/characters/${parts[0]}/${parts[1]}`
			const wanted = `${parts[2]}.webp`
			try {
				const names = await project.listDirectory(directory)
				const hit = names
					.filter(
						(name) =>
							name === wanted ||
							(name.startsWith(`${parts[2]}-`) && name.endsWith('.webp')),
					)
					.sort()
					.at(-1)
				if (hit) return `${directory}/${hit}`
			} catch {
				// Missing or unreadable directory: try the next scope prefix.
			}
		}
	}
	return null
}

/**
 * The cache-relative copy of the unit's current file on disk — the candidate
 * the creator would confirm today, whatever round produced it. Candidate
 * units resolve inside `candidates/`; everything else is a registry asset
 * resolved the way `production.resolveAsset` does (drawn/placeholder only).
 * Files copy into the content-addressed production cache, skipped when the
 * identical copy already exists.
 */
async function currentImageOf(
	project: Project,
	cacheDir: string,
	unit: string,
): Promise<string | null> {
	try {
		let path: string | null = null
		if (isCandidateUnit(unit)) {
			path = await candidateFile(project, unit)
		} else {
			const registry = await resolveRegistry(project, { level: 'series' })
			const entry = registry.entries.find(
				(candidate) =>
					candidate.id === unit &&
					(candidate.status === 'drawn' || candidate.status === 'placeholder'),
			)
			if (entry) {
				// Registry paths are relative to their owning scope; series-scope
				// entries are project-relative already, deeper scopes probe with
				// the volume/work prefixes.
				for (const prefix of await scopePrefixes(project)) {
					try {
						await project.statFile(prefix + entry.path)
						path = prefix + entry.path
						break
					} catch {
						// Absent under this prefix: try the next scope level.
					}
				}
			}
		}
		if (path === null) return null
		return await cacheProductionFile({ cacheDir }, project, path)
	} catch {
		return null
	}
}

export async function readItemCommand(
	project: Project,
	cacheDir: string,
	input: CommandInput<'agentTrace.item'>,
): Promise<CommandOutput<'agentTrace.item'>> {
	const db = project.database
	const all = await loadProjection(project, input.workId)
	const workflow = all.find((entry) => entry.workflowKey === input.workflowKey)
	if (!workflow) return { found: false as const }
	const item = workflow.steps
		.flatMap((step) => step.items)
		.find((entry) => entry.itemKey === input.itemKey)
	if (!item) return { found: false as const }

	// Draw items: join persisted round candidates to their audit runs — same
	// audit scope key, the audit started nearest after the image landed.
	const images: {
		round: number
		index: number
		cachePath: string | null
		at: number
		auditRunId: string | null
		audit: VisualAuditShape | null
	}[] = []
	if (item.stepId === 'draw' || item.stepId === 'candidates') {
		const audits = item.runs.filter(
			(run) => run.promptId === 'art.review-visual',
		)
		const units = new Set<string>()
		for (const run of item.runs) {
			const unit = drawUnit(run)
			if (unit !== undefined) units.add(unit)
		}
		for (const unit of units) {
			const rows = db
				.prepare(
					`SELECT scope_key, round, idx, cache_path, at FROM trace_image
					 WHERE work_id = ? AND scope_key LIKE 'audit:' || ? || ':%'
					 ORDER BY at`,
				)
				.all(input.workId, unit) as {
				scope_key: string
				round: number
				idx: number
				cache_path: string
				at: number
			}[]
			for (const row of rows) {
				const scoped = audits
					.filter((run) => run.scopeKey === row.scope_key)
					.sort((a, b) => a.startedAt - b.startedAt)
				// Nearest audit after the image landed; when journal timestamps
				// predate the write (replayed or legacy rows), the scope key
				// alone still pins round+candidate — fall back to the earliest.
				const audit =
					scoped.find((run) => run.startedAt >= row.at) ?? scoped[0] ?? null
				images.push({
					round: row.round,
					index: row.idx,
					cachePath: (await cacheExists(cacheDir, row.cache_path))
						? row.cache_path
						: null,
					at: row.at,
					auditRunId: audit?.runId ?? null,
					audit: audit ? auditJson(audit.result) : null,
				})
			}
		}
		images.sort((a, b) => a.at - b.at)
	}

	let sourceImage: string | null = null
	if (item.stepId === 'screening')
		sourceImage = await screeningItemSourceImage(project, cacheDir, item)

	let thumbnail = item.thumbnail
	if (thumbnail !== null && !(await cacheExists(cacheDir, thumbnail)))
		thumbnail = null
	// Draw items fall back to their newest surviving round candidate.
	if (thumbnail === null && images.length) {
		const surviving = [...images]
			.reverse()
			.find((image) => image.cachePath !== null)
		thumbnail = surviving?.cachePath ?? null
	}

	// The unit's current file on disk — runs that predate trace-image
	// persistence still have their winner sitting in candidates/ or the
	// asset registry, and that is the image the creator recognizes.
	let currentImage: string | null = null
	if (item.stepId === 'draw' || item.stepId === 'candidates') {
		const unit = item.itemKey.replace(/^draw:/, '')
		currentImage = await currentImageOf(project, cacheDir, unit)
	}
	if (thumbnail === null) thumbnail = currentImage

	return {
		found: true as const,
		item: { ...itemJson(item), thumbnail },
		runs: item.runs.map((run) => runDetailJson(db, run)),
		images,
		sourceImage,
		currentImage,
	}
}

/**
 * Persist one rendered round candidate as a cache thumbnail and record it
 * in `trace_image`. Observability, never part of the paint outcome: any
 * failure logs and the paint continues.
 */
export async function recordTraceImage(
	db: DatabaseSync | undefined,
	cacheDir: string | undefined,
	input: {
		workId: string
		scopeKey: string
		assetId?: string | undefined
		round: number
		index: number
		png: Buffer
	},
): Promise<void> {
	try {
		if (!db || !cacheDir) return
		const webp = await sharp(input.png)
			.resize({
				width: 768,
				height: 768,
				fit: 'inside',
				withoutEnlargement: true,
			})
			.webp({ quality: 80 })
			.toBuffer()
		const hash = createHash('sha256').update(webp).digest('hex')
		const cachePath = `trace/${hash}.webp`
		const destination = join(cacheDir, cachePath)
		try {
			await access(destination, constants.F_OK)
		} catch {
			await mkdir(dirname(destination), { recursive: true })
			await writeFile(destination, webp)
		}
		db.prepare(
			`INSERT OR REPLACE INTO trace_image
				(work_id, scope_key, asset_id, round, idx, cache_path, at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		).run(
			input.workId,
			input.scopeKey,
			input.assetId ?? null,
			input.round,
			input.index,
			cachePath,
			Date.now(),
		)
	} catch {
		// Round persistence must never fail the paint — the audit decides the
		// outcome, the trace image is for the run history alone.
	}
}
