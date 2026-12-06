import type {
	PreparationStageId,
	PreparationStatus,
} from '@novelive/format/model'
import type {
	PreparationSnapshot,
	PreparationStage,
} from '../../contract/production'
import type { Project } from '../index'
import { stageSpend } from './progress'

/**
 * Persisted preparation state machine store (D1). One row per work in
 * project.db `preparation_state`; the table is created here defensively with
 * IF NOT EXISTS so the store is self-sufficient, and the migration chain
 * carries the same DDL plus the `stages` JSON column (schema v13).
 *
 * Every state-machine transition goes through `write`; the per-stage detail
 * (done/total/failures/startedAt/endedAt — no currentLabel, which is only
 * interesting live) is mirrored into `stages` on every counter mutation of a
 * running preparation, so a failed/stopped/crashed preparation keeps its
 * per-stage rows — and their spend windows — across restarts.
 *
 * Crash recovery flips `running` → `stopped`/`crashed` at startup; nothing
 * here decides transitions — this module is the persistence seam.
 */

const ddl = `CREATE TABLE IF NOT EXISTS preparation_state (
	work_id TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	stop_reason TEXT,
	failed_stage TEXT,
	error_code TEXT, error_message TEXT,
	blocked_kind TEXT, blocked_work_id TEXT, blocked_volume_id TEXT, blocked_label TEXT,
	updated_at INTEGER NOT NULL
) STRICT`

/** Pre-v13 databases lack the stages column; installing it here keeps the
 * store self-sufficient exactly like the table DDL above (the migration
 * chain carries the canonical version bump). */
function ensureSchema(project: Project) {
	project.database.exec(ddl)
	const columns = project.database
		.prepare("SELECT name FROM pragma_table_info('preparation_state')")
		.all()
		.map((row) => String(Object.values(row as object)[0]))
	if (!columns.includes('stages'))
		project.database.exec(
			'ALTER TABLE preparation_state ADD COLUMN stages TEXT CHECK (stages IS NULL OR json_valid(stages))',
		)
}

/** The persisted per-stage detail: counters and window bounds, never the
 * in-flight label and never spend (spend is re-summed from `usage`). */
type PersistedStage = {
	id: PreparationStageId
	status: PreparationStage['status']
	done: number
	total: number
	failures: number
	startedAt?: number
	endedAt?: number
}

function seal(stages: PreparationStage[]): PersistedStage[] {
	return stages.map((stage) => ({
		id: stage.id,
		status: stage.status,
		done: stage.done,
		total: stage.total,
		failures: stage.failures,
		...(stage.startedAt !== undefined ? { startedAt: stage.startedAt } : {}),
		...(stage.endedAt !== undefined ? { endedAt: stage.endedAt } : {}),
	}))
}

function restore(persisted: PersistedStage[]): PreparationStage[] {
	return persisted.map((stage) => ({
		...stage,
		spend: {
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		},
	}))
}

export type PreparationStateRow = {
	status: PreparationStatus
	stopReason?: 'user' | 'crashed'
	failedStage?: PreparationStageId
	error?: { code: string; message: string }
	blocked?: {
		kind: 'earlier-volume' | 'visual-owner'
		workId: string
		volumeId?: string
		label?: string
	}
	updatedAt: number
}

/**
 * 「视觉活动发生过」的持久行判定（task06 契约修订 fx-ui §2 的共享边界）：
 * session 的 workbenchVisual 与队列的 visualPending 投影共用——准备状态行
 * 只有在视觉弧（筛选/候选）真正开始过之后才算视觉活动。停在/失败在
 * 预读/综合（纯文本阶段）的准备一行视觉单元都没跑：工作台还没有一张卡、
 * 一个候选，把作品投成「等待视觉定稿」会让书库/队列/概览页全都指向
 * 一个空工作台。done 必然跑过视觉弧（视觉舞台在 done 前要么做完要么
 * 按 PREP 语义跳过）；其余状态则按持久化的阶段行判断——screening 或
 * candidates 曾离开 pending（开始过，不论成败）即视觉活动。
 *
 * 阶段行在每次计数变动时落盘（persistPreparationStages），停止/失败/
 * 崩溃后依然如实留着准备跑到哪一段；老库没有 stages 列内容时退化
 * 为旧边界（非 idle/blocked/running 即活动），宁可多亮不漏亮。
 */
export function preparationReachedVisualStages(
	project: Project,
	workId: string,
	persisted: PreparationStateRow,
): boolean {
	if (persisted.status === 'idle' || persisted.status === 'blocked')
		return false
	if (persisted.status === 'running') return false
	if (persisted.status === 'done') return true
	const stages = readPreparationStages(project, workId)
	if (!stages.length) return true
	return stages.some(
		(stage) =>
			(stage.id === 'screening' || stage.id === 'candidates') &&
			stage.status !== 'pending',
	)
}

export function writePreparationState(
	project: Project,
	workId: string,
	state: Omit<PreparationStateRow, 'updatedAt'> & { updatedAt?: number },
): PreparationStateRow {
	ensureSchema(project)
	const row: PreparationStateRow = {
		...state,
		updatedAt: state.updatedAt ?? Date.now(),
	}
	project.database
		.prepare(
			`INSERT INTO preparation_state
			(work_id, status, stop_reason, failed_stage, error_code, error_message,
			 blocked_kind, blocked_work_id, blocked_volume_id, blocked_label, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(work_id) DO UPDATE SET
				status = excluded.status,
				stop_reason = excluded.stop_reason,
				failed_stage = excluded.failed_stage,
				error_code = excluded.error_code,
				error_message = excluded.error_message,
				blocked_kind = excluded.blocked_kind,
				blocked_work_id = excluded.blocked_work_id,
				blocked_volume_id = excluded.blocked_volume_id,
				blocked_label = excluded.blocked_label,
				updated_at = excluded.updated_at`,
		)
		.run(
			workId,
			row.status,
			row.stopReason ?? null,
			row.failedStage ?? null,
			row.error?.code ?? null,
			row.error?.message ?? null,
			row.blocked?.kind ?? null,
			row.blocked?.workId ?? null,
			row.blocked?.volumeId ?? null,
			row.blocked?.label ?? null,
			row.updatedAt,
		)
	return row
}

/**
 * Mirror the live stage counters into the row's `stages` JSON column. Called
 * on every progress mutation of the consuming session's preparation: the
 * write is one small JSON document per unit settle (seconds apart), cheaper
 * than re-deriving anything, and it is the only way a restart can show how
 * far preparation got (PREP-6) with windows intact for per-stage spend.
 */
export function persistPreparationStages(
	project: Project,
	workId: string,
	stages: readonly PreparationStage[],
): void {
	ensureSchema(project)
	project.database
		.prepare('UPDATE preparation_state SET stages = ? WHERE work_id = ?')
		.run(JSON.stringify(seal([...stages])), workId)
}

export function readPreparationState(
	project: Project,
	workId: string,
): PreparationStateRow | undefined {
	ensureSchema(project)
	const row = project.database
		.prepare(
			`SELECT status, stop_reason, failed_stage, error_code, error_message,
				blocked_kind, blocked_work_id, blocked_volume_id, blocked_label, updated_at
			FROM preparation_state WHERE work_id = ?`,
		)
		.get(workId) as
		| {
				status: PreparationStatus
				stop_reason: 'user' | 'crashed' | null
				failed_stage: PreparationStageId | null
				error_code: string | null
				error_message: string | null
				blocked_kind: 'earlier-volume' | 'visual-owner' | null
				blocked_work_id: string | null
				blocked_volume_id: string | null
				blocked_label: string | null
				updated_at: number
		  }
		| undefined
	if (!row) return undefined
	return {
		status: row.status,
		...(row.stop_reason ? { stopReason: row.stop_reason } : {}),
		...(row.failed_stage ? { failedStage: row.failed_stage } : {}),
		...(row.error_code
			? { error: { code: row.error_code, message: row.error_message ?? '' } }
			: {}),
		...(row.blocked_kind && row.blocked_work_id
			? {
					blocked: {
						kind: row.blocked_kind,
						workId: row.blocked_work_id,
						...(row.blocked_volume_id
							? { volumeId: row.blocked_volume_id }
							: {}),
						...(row.blocked_label ? { label: row.blocked_label } : {}),
					},
				}
			: {}),
		updatedAt: row.updated_at,
	}
}

/** Persisted per-stage detail rows (empty when the run never wrote any or
 * the database predates the stages column). */
export function readPreparationStages(
	project: Project,
	workId: string,
): PreparationStage[] {
	ensureSchema(project)
	const row = project.database
		.prepare('SELECT stages FROM preparation_state WHERE work_id = ?')
		.get(workId) as { stages: string | null } | undefined
	if (!row?.stages) return []
	const parsed = JSON.parse(row.stages) as PersistedStage[]
	return restore(parsed)
}

/** Running preparations that crashed with the app become stopped/crashed. */
export function crashInterruptedPreparations(project: Project): string[] {
	ensureSchema(project)
	const rows = project.database
		.prepare("SELECT work_id FROM preparation_state WHERE status = 'running'")
		.all() as { work_id: string }[]
	for (const { work_id } of rows)
		writePreparationState(project, work_id, {
			status: 'stopped',
			stopReason: 'crashed',
		})
	return rows.map(({ work_id }) => work_id)
}

/**
 * Build the snapshot `preparation` field for one work: persisted state
 * machine fields plus per-stage rows. Live counters win while a progress
 * reporter is active for the project — except for a work parked in the
 * blocked state: the shared series reporter is then counting other volumes'
 * units, so the work's own persisted rows (empty when it never got that
 * far) are the honest detail. The persisted stage rows carry the detail
 * otherwise — a stopped/failed/crashed preparation never loses how far it
 * got, and stage spend windows survive restarts because their startedAt/
 * endedAt are persisted with the counters.
 * Returns undefined for idle/never-started works with nothing to show.
 */
export function preparationSnapshot(
	project: Project,
	workId: string,
	liveStages: (() => PreparationStage[]) | undefined,
): PreparationSnapshot | undefined {
	const persisted = readPreparationState(project, workId)
	const live = liveStages?.() ?? []
	const stages =
		live.length && persisted?.status !== 'blocked'
			? live
			: readPreparationStages(project, workId)
	for (const stage of stages) stageSpend(project, workId, [stage])
	if (persisted?.status === 'idle') return undefined
	if (!persisted && !stages.length) return undefined
	const status: PreparationSnapshot['status'] = persisted?.status ?? 'running'
	return {
		status,
		stages,
		...(persisted?.stopReason ? { stopReason: persisted.stopReason } : {}),
		...(persisted?.failedStage ? { failedStage: persisted.failedStage } : {}),
		...(persisted?.error ? { error: persisted.error } : {}),
		...(persisted?.blocked ? { blocked: persisted.blocked } : {}),
		updatedAt: persisted?.updatedAt ?? Date.now(),
	}
}
