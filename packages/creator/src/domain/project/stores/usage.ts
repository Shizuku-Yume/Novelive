import type { DatabaseSync } from 'node:sqlite'
import type { CrewRole, UsageRecord, UsageSummaryRow } from '../types'
import {
	CapabilityStore,
	createTransactionState,
	type TransactionState,
} from './common'

interface UsageRow {
	origin: UsageRecord['origin']
	elapsed_ms: number | null
	cache_write_tokens: number | null
	request_key: string
	kind: 'text' | 'image'
	chapter_id: string | null
	task_id: string | null
	work_id: string
	session_id: string | null
	role: CrewRole
	model: string
	connection: string
	input_tokens: number
	output_tokens: number
	cache_read_tokens: number
	image_count: number
	created_at: number
}

interface UsageAggregateRow {
	cache_write_tokens: number
	group_key: string
	input_tokens: number
	output_tokens: number
	cache_read_tokens: number
	image_count: number
	entry_count: number
}

function mapUsage(row: UsageRow): UsageRecord {
	return {
		origin: row.origin,
		elapsedMs: row.elapsed_ms,
		cacheWriteTokens: row.cache_write_tokens,
		requestKey: row.request_key,
		kind: row.kind,
		chapterId: row.chapter_id,
		taskId: row.task_id,
		workId: row.work_id,
		sessionId: row.session_id,
		role: row.role,
		model: row.model,
		connection: row.connection,
		inputTokens: row.input_tokens,
		outputTokens: row.output_tokens,
		cacheReadTokens: row.cache_read_tokens,
		imageCount: row.image_count,
		createdAt: row.created_at,
	}
}

export interface RecordUsageInput {
	origin?: UsageRecord['origin']
	cacheWriteTokens?: number | null
	requestKey: string
	kind: 'text' | 'image'
	chapterId?: string | null
	taskId?: string | null
	/** Dispatch creates the row; the first receipt fills its counters. */
	pending?: boolean
	workId: string
	sessionId?: string | null
	role: CrewRole
	model: string
	connection: string
	inputTokens?: number
	outputTokens?: number
	cacheReadTokens?: number
	imageCount?: number
	now?: number
}

export class UsageStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- Usage ---

	recordUsage(input: RecordUsageInput): UsageRecord {
		this.db
			.prepare(
				`INSERT INTO usage (
					request_key, kind, chapter_id, task_id, settled, work_id, session_id, role,
					model, connection, input_tokens, output_tokens, cache_read_tokens, image_count, created_at,
					origin, cache_write_tokens
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(request_key) DO UPDATE SET
					input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
					cache_read_tokens = excluded.cache_read_tokens, image_count = excluded.image_count,
					cache_write_tokens = excluded.cache_write_tokens,
					elapsed_ms = CASE WHEN excluded.created_at >= usage.created_at THEN excluded.created_at - usage.created_at END,
					settled = 1
				WHERE usage.settled = 0 AND excluded.settled = 1 AND usage.work_id = excluded.work_id AND usage.kind = excluded.kind`,
			)
			.run(
				input.requestKey,
				input.kind,
				input.chapterId ?? null,
				input.taskId ?? null,
				input.pending ? 0 : 1,
				input.workId,
				input.sessionId ?? null,
				input.role,
				input.model,
				input.connection,
				input.inputTokens ?? 0,
				input.outputTokens ?? 0,
				input.cacheReadTokens ?? 0,
				input.imageCount ?? 0,
				input.now ?? Date.now(),
				input.origin ?? null,
				input.pending
					? null
					: (input.cacheWriteTokens ?? (input.kind === 'image' ? 0 : null)),
			)
		const row = this.db
			.prepare('SELECT * FROM usage WHERE request_key = ?')
			.get(input.requestKey) as unknown as UsageRow
		return mapUsage(row)
	}

	summarizeUsage(
		workId: string,
		groupBy: 'day' | 'model' | 'role' = 'model',
	): UsageSummaryRow[] {
		const groupExpr =
			groupBy === 'day'
				? "strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', 'localtime')"
				: groupBy === 'role'
					? 'role'
					: 'model'
		const rows = this.db
			.prepare(
				`SELECT
					${groupExpr} AS group_key,
					COALESCE(SUM(input_tokens), 0) AS input_tokens,
					COALESCE(SUM(output_tokens), 0) AS output_tokens,
					COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
					COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
					COALESCE(SUM(image_count), 0) AS image_count,
					COUNT(*) AS entry_count
				FROM usage
				WHERE work_id = ?
				GROUP BY ${groupExpr}
				ORDER BY group_key ASC`,
			)
			.all(workId) as unknown as UsageAggregateRow[]
		return rows.map((row) => ({
			groupKey: row.group_key,
			cacheWriteTokens: row.cache_write_tokens,
			totalInputTokens:
				row.input_tokens + row.cache_read_tokens + row.cache_write_tokens,
			inputTokens: row.input_tokens,
			outputTokens: row.output_tokens,
			cacheReadTokens: row.cache_read_tokens,
			imageCount: row.image_count,
			requestCount: row.entry_count,
		}))
	}
}
