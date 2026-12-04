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
 * 聚合粒度（IPC-09）：一次「步骤尝试」一条记录，不是一行 journal 一条。
 * 调度器为每一次写／审稿／演出尝试生成步骤级运行身份，穿透
 * `withAgentWorkflow` 写进该尝试全部模型调用（plan、逐场景 write、审稿
 * 修订……）的 `workflow_id`；这里按 `(workflow_id, stage)` 复合分组：
 * 新形状的 journal 一次尝试只产一个 stage 的行（写步骤的 plan／scene-write
 * 等全是 stage 'write'，审稿各 lane 全是 'review'），复合键与裸 workflow
 * 分组完全等价；改动前的旧形状用 run 级 workflow（pump 一次派发一个 run，
 * 写→审稿→演出共享同一个 `task.run_id` 作 workflow_id），同一 workflow 下
 * 三个阶段的行靠 stage 拆回各自步骤的记录，不会塌成一条吞掉审稿与演出的
 * bogus 'write' 记录。`workflow_id` 为 NULL 的旧行（升级前的 journal）退回
 * 自身 run_id 独立成组（recorder 缺省 workflow = 自身 runId，单行自指
 * 天然一人一组）。记录的 `runId` 就是这个身份——`production.chapterRecord`
 * 事件载荷的 `runId` 是同一个值（终态 `run_step.step_id`），运行记录抽屉
 * 据此把两路来源对齐成同一张卡。`seq` 取组内最早 `started_at`（毫秒时间轴，
 * 仅作排序 tiebreak），`at` 是 ISO 时间（组内最后结束时间；有未结束行时
 * 取最晚开始时间）。
 *
 * 语义边界（消费方必须知道的三件事）：
 * - step 只有 write／review／stage。出图（draw）按资产而非章节运行，journal 里
 *   没有 chapter_id，画在批次里的归属只有调度器知道——这里不重建 draw 记录，
 *   调用方仍由实时事件流补。
 * - 每次尝试（含同一 scope key 的多次重试、transient 重试的每一遍）各出
 *   一条记录，与实时事件流一致；不是按 scope key 去重的「每步一条」。
 * - 重建的记录永远没有 `errorKind`：journal 只存自由文本 `reason`（进 detail），
 *   类型化的 issue kind 恢复不出来——抽屉渲染时必须容忍 errorKind 缺失。
 *
 * 旧形状兼容（升级前的真实用户工程）：run 级 workflow 的写／审稿／演出按
 * stage 拆开后，记录的 `runId` 是历史 run 级 workflow id——事件侧记录的
 * runId 是当时的随机 `run_step` 主键，两个随机值永不相等，journal 卡与
 * 重放事件卡不可能去重（抽屉里一条步骤两张卡）。这是装饰性重复，数据上
 * 不可恢复——旧行没有写下任何能对齐两份身份的信息。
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
	/**
	 * 记录身份（IPC-09）：这次步骤尝试的 workflow_id（组内行的共享身份；
	 * 无 workflow 的旧行退回自身 run_id）。与 `production.chapterRecord`
	 * 事件载荷的 runId 同值同源，消费方（ChapterRecords 抽屉）按它把
	 * journal 与实时事件两路来源去重成同一张卡。
	 */
	runId: string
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
	const runs = rows.map(summarize).filter((run) => recordSteps.has(run.stage))
	// 按步骤尝试身份复合键 (workflow_id, stage) 分组：新形状一次尝试只产
	// 一个 stage 的行，复合键与裸 workflow 分组等价；旧形状（run 级
	// workflow）写/审稿/演出共享同一 workflow_id，靠 stage 拆回三条步骤
	// 记录。summarize 已把 NULL workflow_id 退回自身 runId（单行自指，
	// 天然一人一组）——行顺序即 started_at/run_id 排序，组内保持这个时间序。
	const groups = new Map<string, AgentRunSummary[]>()
	for (const run of runs) {
		const key = JSON.stringify([run.workflowId, run.stage])
		const bucket = groups.get(key)
		if (bucket) bucket.push(run)
		else groups.set(key, [run])
	}
	const records: ChapterStepRecord[] = []
	for (const members of groups.values()) {
		const first = members[0]
		if (!first) continue
		const statuses = members.map(recordStatusOf)
		const status = statuses.includes('running')
			? 'running'
			: statuses.includes('failed')
				? 'failed'
				: statuses.includes('cancelled')
					? 'cancelled'
					: 'done'
		const startedAt = Math.min(...members.map((run) => run.startedAt))
		const endedAts = members
			.map((run) => run.endedAt)
			.filter((at): at is number => at !== null)
		const atMs =
			status === 'running' || endedAts.length === 0
				? Math.max(...members.map((run) => run.startedAt))
				: Math.max(...endedAts)
		const reasons = [
			...new Set(
				members
					.filter((run) => recordStatusOf(run) === 'failed' && run.reason)
					.map((run) => run.reason as string),
			),
		]
		records.push({
			step: first.stage as ChapterStepRecord['step'],
			status,
			...(status === 'failed' && reasons.length
				? { detail: reasons.join('\n') }
				: {}),
			runId: first.workflowId,
			seq: startedAt,
			at: new Date(atMs).toISOString(),
		})
	}
	return records.sort((a, b) => a.seq - b.seq || a.runId.localeCompare(b.runId))
}
