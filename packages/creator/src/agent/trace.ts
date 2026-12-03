import type { DatabaseSync } from 'node:sqlite'
import type { AgentEventKind } from './kernel.js'

/**
 * Read-side of the run journal: projections of the `agent_run`/`agent_event`
 * tables written by the kernel. Consumed by the `agentTrace.*` contract
 * commands (trace viewer panel) and by the chat `read_trace` tool.
 */
/**
 * Creator-facing usage projection: the kernel persists pi-ai `Usage` (with
 * `cost` and optional reasoning/1h-cache fields); the viewer shows the five
 * token counters, so the projection keeps exactly those. Keys are read by
 * name — a missing or malformed counter degrades to 0, never drops the row.
 */
export type AgentTraceUsage = {
	input: number
	output: number
	cacheRead: number
	cacheWrite: number
	totalTokens: number
}

export type AgentRunStatus =
	| 'running'
	| 'ok'
	| 'partial'
	| 'escalated'
	| 'interrupted'

export type AgentRunSummary = {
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
	status: AgentRunStatus
	reason: string | null
	startedAt: number
	endedAt: number | null
	usage: AgentTraceUsage | null
	unresolvedCount: number
}

export type AgentTraceEvent = {
	seq: number
	kind: AgentEventKind
	at: number
	payload: unknown
}

export type AgentRunStats = {
	turns: number
	toolCalls: number
	verifyAttempts: number
	verifyRejections: number
	compactions: number
	retries: number
}

type SqlRow = Record<string, unknown>

function usageOf(json: unknown): AgentTraceUsage | null {
	if (typeof json !== 'string' || json === '') return null
	// Corrupt journal JSON is a data-integrity error and must propagate rather
	// than be silently treated as missing usage.
	const value: unknown = JSON.parse(json)
	if (value === null || typeof value !== 'object' || Array.isArray(value))
		return null
	const counter = (key: string) => {
		if (!(key in (value as object))) return 0
		const field = (value as Record<string, unknown>)[key]
		return typeof field === 'number' ? field : 0
	}
	return {
		input: counter('input'),
		output: counter('output'),
		cacheRead: counter('cacheRead'),
		cacheWrite: counter('cacheWrite'),
		totalTokens: counter('totalTokens'),
	}
}

function unresolvedCountOf(json: unknown): number {
	if (typeof json !== 'string' || json === '') return 0
	// Corrupt journal JSON is a data-integrity error and must propagate.
	const value: unknown = JSON.parse(json)
	return Array.isArray(value) ? value.length : 0
}

function textOrNull(value: unknown): string | null {
	return typeof value === 'string' ? value : null
}

function numberOrNull(value: unknown): number | null {
	return typeof value === 'number' ? value : null
}

function summarize(row: SqlRow): AgentRunSummary {
	return {
		runId: row.run_id as string,
		parentRunId: textOrNull(row.parent_run_id),
		workflowId: textOrNull(row.workflow_id) ?? (row.run_id as string),
		reusedFromRunId: textOrNull(row.reused_from_run_id),
		stage: row.stage as string,
		scopeKey: row.scope_key as string,
		chapterId: textOrNull(row.chapter_id),
		sceneId: textOrNull(row.scene_id),
		assetId: textOrNull(row.asset_id),
		promptId: row.prompt_id as string,
		promptVersion: row.prompt_version as number,
		role: row.role as string,
		model: row.model as string,
		status: row.status as AgentRunStatus,
		reason: textOrNull(row.reason),
		startedAt: row.started_at as number,
		endedAt: numberOrNull(row.ended_at),
		usage: usageOf(row.usage_json),
		unresolvedCount: unresolvedCountOf(row.unresolved_json),
	}
}

export const agentTracePageSize = 20

export type AgentRunFilter = {
	workId: string
	chapterId?: string
	stage?: string
	workflowId?: string
	/** Zero-based page index; pages are newest-first, `pageSize` rows each. */
	page?: number
	pageSize?: number
}

export type AgentRunPage = {
	runs: AgentRunSummary[]
	page: number
	pageSize: number
	total: number
	hasMore: boolean
}

/**
 * Newest-first paginated run list. Pagination uses OFFSET because pages are
 * small and random-access: the viewer jumps back and forth between pages.
 */
export function listAgentRuns(
	db: DatabaseSync,
	filter: AgentRunFilter,
): AgentRunPage {
	const pageSize = Math.max(
		1,
		Math.min(filter.pageSize ?? agentTracePageSize, 100),
	)
	const page = Math.max(0, filter.page ?? 0)
	const where = ['work_id = ?']
	const args: (string | number)[] = [filter.workId]
	if (filter.chapterId !== undefined) {
		where.push('chapter_id = ?')
		args.push(filter.chapterId)
	}
	if (filter.stage !== undefined) {
		where.push('stage = ?')
		args.push(filter.stage)
	}
	if (filter.workflowId !== undefined) {
		where.push('(workflow_id = ? OR (workflow_id IS NULL AND run_id = ?))')
		args.push(filter.workflowId, filter.workflowId)
	}
	const clause = where.join(' AND ')
	const countRow = db
		.prepare(`SELECT COUNT(*) AS count FROM agent_run WHERE ${clause}`)
		.get(...args)
	const total =
		countRow && typeof countRow.count === 'number' ? countRow.count : 0
	const rows = db
		.prepare(
			`SELECT * FROM agent_run WHERE ${clause}
			 ORDER BY started_at DESC, run_id
			 LIMIT ? OFFSET ?`,
		)
		.all(...args, pageSize, page * pageSize) as SqlRow[]
	return {
		runs: rows.map(summarize),
		page,
		pageSize,
		total,
		hasMore: (page + 1) * pageSize < total,
	}
}

/** Distinct stages present in the journal for one work, sorted. */
export function listAgentRunStages(db: DatabaseSync, workId: string): string[] {
	const rows = db
		.prepare(
			'SELECT DISTINCT stage FROM agent_run WHERE work_id = ? ORDER BY stage',
		)
		.all(workId) as { stage: string }[]
	return rows.map((row) => row.stage)
}

function parsePayloadJson(json: string | null): unknown {
	if (json === null) return {}
	// Corrupt journal JSON is a data-integrity error and must propagate.
	return JSON.parse(json) as unknown
}

function numberField(payload: object, key: string): number {
	if (!(key in payload)) return 0
	const value = (payload as Record<string, unknown>)[key]
	return typeof value === 'number' ? value : 0
}

function stringField(payload: object, key: string): string {
	if (!(key in payload)) return ''
	const value = (payload as Record<string, unknown>)[key]
	return typeof value === 'string' ? value : ''
}

/**
 * Compact per-kind payload projections. `detail: 'full'` keeps the stored
 * payload verbatim for the collapsed raw-data section of the viewer; summary
 * payloads keep only creator-legible scalars.
 */
function summarizeEventPayload(kind: string, payload: unknown): unknown {
	if (payload === null || typeof payload !== 'object' || Array.isArray(payload))
		return {}
	switch (kind) {
		case 'request':
			return {
				modelCallId: stringField(payload, 'modelCallId') || undefined,
				turn: numberField(payload, 'turn'),
				stopReason: stringField(payload, 'stopReason'),
				input: numberField(payload, 'input'),
				output: numberField(payload, 'output'),
				cacheRead: numberField(payload, 'cacheRead'),
				cacheWrite: numberField(payload, 'cacheWrite'),
			}
		case 'tool_call':
			return {
				modelCallId: stringField(payload, 'modelCallId') || undefined,
				toolCallId: stringField(payload, 'toolCallId') || undefined,
				tool: stringField(payload, 'tool'),
				args: stringField(payload, 'args'),
			}
		case 'tool_result':
			return {
				modelCallId: stringField(payload, 'modelCallId') || undefined,
				toolCallId: stringField(payload, 'toolCallId') || undefined,
				tool: stringField(payload, 'tool'),
				isError:
					'isError' in payload &&
					(payload as Record<string, unknown>).isError === true,
				durationMs: numberField(payload, 'durationMs'),
			}
		case 'verify': {
			const rawRejected =
				'rejected' in payload
					? (payload as Record<string, unknown>).rejected
					: undefined
			const rejected = Array.isArray(rawRejected)
				? rawRejected
						.filter(
							(item): item is Record<string, unknown> =>
								item !== null &&
								typeof item === 'object' &&
								!Array.isArray(item),
						)
						.map((item) => ({
							pointer: typeof item.pointer === 'string' ? item.pointer : '',
							reason: typeof item.reason === 'string' ? item.reason : '',
						}))
				: []
			return { attempt: numberField(payload, 'attempt'), rejected }
		}
		case 'budget':
			return {
				remaining: numberField(payload, 'remaining'),
				softAt: numberField(payload, 'softAt'),
			}
		case 'retry':
			return {
				modelCallId: stringField(payload, 'modelCallId') || undefined,
				attempt: numberField(payload, 'attempt'),
				reason: stringField(payload, 'reason'),
			}
		case 'compact':
			return { reason: stringField(payload, 'reason') }
		case 'error':
			return { message: stringField(payload, 'message') }
		default:
			return payload
	}
}

export function listAgentEvents(
	db: DatabaseSync,
	runId: string,
	options: { detail?: 'summary' | 'full' } = {},
): AgentTraceEvent[] {
	const rows = db
		.prepare(
			`SELECT seq, kind, payload_json, at FROM agent_event
			 WHERE run_id = ? ORDER BY seq`,
		)
		.all(runId) as {
		seq: number
		// Kernel and kernel-recorded runs (e.g. chat.main) write agent_event rows using AgentEventKind.
		kind: AgentEventKind
		payload_json: string | null
		at: number
	}[]
	const full = options.detail === 'full'
	return rows.map((row) => ({
		seq: row.seq,
		kind: row.kind,
		at: row.at,
		payload: full
			? parsePayloadJson(row.payload_json)
			: summarizeEventPayload(row.kind, parsePayloadJson(row.payload_json)),
	}))
}

/** Loop-shape statistics derived from the event stream of one run. */
export function agentRunStats(db: DatabaseSync, runId: string): AgentRunStats {
	const rows = db
		.prepare(
			'SELECT kind, payload_json FROM agent_event WHERE run_id = ? ORDER BY seq',
		)
		.all(runId) as { kind: string; payload_json: string | null }[]
	const stats: AgentRunStats = {
		turns: 0,
		toolCalls: 0,
		verifyAttempts: 0,
		verifyRejections: 0,
		compactions: 0,
		retries: 0,
	}
	for (const row of rows) {
		if (row.kind === 'request') stats.turns++
		else if (row.kind === 'tool_call') stats.toolCalls++
		else if (row.kind === 'compact') stats.compactions++
		else if (row.kind === 'retry') stats.retries++
		else if (row.kind === 'model_attempt') {
			const payload = parsePayloadJson(row.payload_json)
			if (
				payload !== null &&
				typeof payload === 'object' &&
				numberField(payload, 'attempt') > 1
			)
				stats.retries++
		} else if (row.kind === 'verify') {
			stats.verifyAttempts++
			const payload = parsePayloadJson(row.payload_json)
			if (
				payload !== null &&
				typeof payload === 'object' &&
				!Array.isArray(payload) &&
				'rejected' in payload
			) {
				const rejected = (payload as Record<string, unknown>).rejected
				if (Array.isArray(rejected)) stats.verifyRejections += rejected.length
			}
		}
	}
	return stats
}

function parseStoredJson(json: string | null): unknown {
	if (json === null) return undefined
	// Corrupt journal JSON is a data-integrity error and must propagate.
	return JSON.parse(json) as unknown
}

export type AgentRunDetail = {
	summary: AgentRunSummary
	stats: AgentRunStats
	result: unknown
	unresolved: unknown
	events: AgentTraceEvent[]
}

/**
 * One run with derived statistics and its event stream. Raw `result` and
 * `unresolved` payloads are included only at `detail: 'full'` (the viewer's
 * collapsed raw section); events follow the same flag.
 */
export function readAgentRun(
	db: DatabaseSync,
	workId: string,
	runId: string,
	options: { detail?: 'summary' | 'full' } = {},
): AgentRunDetail | undefined {
	const row = db
		.prepare('SELECT * FROM agent_run WHERE run_id = ? AND work_id = ?')
		.get(runId, workId) as SqlRow | undefined
	if (!row) return undefined
	const full = options.detail === 'full'
	return {
		summary: summarize(row),
		stats: agentRunStats(db, runId),
		result: full ? parseStoredJson(textOrNull(row.result_json)) : undefined,
		unresolved: full
			? parseStoredJson(textOrNull(row.unresolved_json))
			: undefined,
		events: listAgentEvents(db, runId, options),
	}
}

/**
 * Contract-shaped facades consumed by the command registry. The registry
 * validates input and output against `agentTraceCommands`, so these functions
 * only adapt the generic queries above to the two command shapes.
 */
export function listRunsCommand(
	db: DatabaseSync,
	input: {
		workId: string
		chapterId?: string
		stage?: string
		workflowId?: string
		page?: number
		pageSize?: number
	},
) {
	const page = listAgentRuns(db, input)
	return {
		runs: page.runs,
		stages: listAgentRunStages(db, input.workId),
		page: page.page,
		pageSize: page.pageSize,
		total: page.total,
		hasMore: page.hasMore,
	}
}

export function readRunCommand(
	db: DatabaseSync,
	input: { workId: string; runId: string; detail?: 'summary' | 'full' },
) {
	const detail = readAgentRun(db, input.workId, input.runId, {
		...(input.detail !== undefined ? { detail: input.detail } : {}),
	})
	if (!detail) return { found: false as const }
	return {
		found: true as const,
		summary: detail.summary,
		stats: detail.stats,
		events: detail.events,
		...(detail.result !== undefined ? { result: detail.result } : {}),
		...(detail.unresolved !== undefined
			? { unresolved: detail.unresolved }
			: {}),
	}
}

/**
 * 持久化章节运行记录：从 run journal 重建一章各步骤（写／审稿／演出）的
 * 运行历史。制作页的运行记录抽屉原来只读创作端内存里的事件缓冲，创作端
 * 重启后全部丢失；journal 表存在 project.db 里，重启后照常可读。
 *
 * 形状对齐 `production.chapterRecord` 事件载荷，便于调用方合并两路来源；
 * `seq` 取 run 的 `started_at`（journal 的毫秒时间轴，**不保证唯一**——同一
 * 毫秒的两次运行靠 `run_id` 定序但 `seq` 相同，消费方去重时应该按 `(seq, step)`
 * 或自行加 tiebreak），`at` 是 ISO 时间（结束时间，未结束的 run 取开始时间）。
 *
 * 语义边界（消费方必须知道的三件事）：
 * - step 只有 write／review／stage。出图（draw）按资产而非章节运行，journal 里
 *   没有 chapter_id，画在批次里的归属只有调度器知道——这里不重建 draw 记录，
 *   调用方仍由实时事件流补。
 * - 每次运行（含同一 scope key 的多次重试）各出一条记录，与实时事件流一致；
 *   不是按 scope key 去重的「每步一条」。
 * - 重建的记录永远没有 `errorKind`：journal 只存自由文本 `reason`（进 detail），
 *   类型化的 issue kind 恢复不出来——抽屉渲染时必须容忍 errorKind 缺失。
 *
 * 缓存复用行（`reused_from_run_id IS NOT NULL`）不是真实执行：内核为复用链
 * 记账时会补一行零用量、立即可终态的行，其中的 reused 'partial' 会被误读成
 * 幻影失败，因此与 journal 自身的复用查询一样过滤掉。代价是全部由缓存喂饱的
 * 重跑不产生新记录——与实时事件行为一致（调度器也不为复用补发记录）。
 */
export type ChapterStepRecord = {
	step: 'write' | 'review' | 'stage'
	status: 'running' | 'done' | 'failed' | 'cancelled'
	detail?: string
	seq: number
	at: string
}

const recordSteps = new Set(['write', 'review', 'stage'])

/**
 * Journal 结局 → 记录状态：`running` 原样保留（创作者重启前刚好跑着的 run
 * 会被下一次同 scope 的 run 顶成 interrupted）；`interrupted` 是取消或进程中断，
 * 归 `cancelled`；`ok` 完成；`partial`／`escalated` 是失败结局，`reason` 进 detail。
 */
function recordStatusOf(run: AgentRunSummary): ChapterStepRecord['status'] {
	if (run.status === 'running') return 'running'
	if (run.status === 'interrupted') return 'cancelled'
	if (run.status === 'ok') return 'done'
	return 'failed'
}

export function listChapterStepRecords(
	db: DatabaseSync,
	input: { workId: string; chapterId: string },
): ChapterStepRecord[] {
	const rows = db
		.prepare(
			`SELECT * FROM agent_run
			 WHERE work_id = ? AND chapter_id = ? AND reused_from_run_id IS NULL
			 ORDER BY started_at, run_id`,
		)
		.all(input.workId, input.chapterId) as SqlRow[]
	// 同一 scope key 的多次尝试是同一步的重跑，各自都是独立的一次运行记录；
	// 只过滤不属于章节四步的阶段（preview/synthesis 等卷级 run 不带 chapter_id，
	// 但防御性地按 stage 白名单过滤，journal 里混进 chat 等行时不会误报）。
	return rows.flatMap((row) => {
		const run = summarize(row)
		if (!recordSteps.has(run.stage)) return []
		const status = recordStatusOf(run)
		const at = new Date(run.endedAt ?? run.startedAt).toISOString()
		return [
			{
				step: run.stage as ChapterStepRecord['step'],
				status,
				...(status === 'failed' && run.reason ? { detail: run.reason } : {}),
				seq: run.startedAt,
				at,
			},
		]
	})
}
