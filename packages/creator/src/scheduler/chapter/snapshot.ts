import type { WorkPhase } from '@novelive/format/model'
import type { IssueKind } from '../../contract/errors'
import type {
	ProductionChapter,
	ProductionSnapshot,
} from '../../contract/production'
import { issueKindOf, legacyFailureKind } from './failure-kind'
import type { SchedulerHost } from './host'
import { work } from './state'
import { type PauseReason, type RunLogEntry, shownStep } from './types'

export function snapshot(
	host: SchedulerHost,
	workId: string,
): ProductionSnapshot {
	const workRow = work(host, workId)
	const rows = host.all<{
		chapter_id: string
		user_state: 'waiting' | 'producing' | 'published'
		flagged: number
		prioritized: number
		placeholder: number
		task_id: string
		phase: keyof typeof shownStep
	}>(
		`SELECT c.chapter_id, c.user_state, c.flagged, c.prioritized, c.placeholder, t.task_id, t.phase
		FROM chapter c JOIN task t ON t.work_id = c.work_id AND t.kind = 'chapter' AND t.ref_id = c.chapter_id
		WHERE c.work_id = ? ORDER BY c.ord`,
		workId,
	)
	let blockedChapterId: string | undefined
	const chapters = rows.map((row): ProductionChapter => {
		const issue = row.flagged ? chapterIssue(host, row) : undefined
		if (workRow.reason === 'chapter_failed' && failed(host, row.task_id)) {
			blockedChapterId = row.chapter_id
		}
		const base = {
			chapterId: row.chapter_id,
			priority: row.prioritized === 1,
			...(issue ? { issue } : {}),
		}
		if (row.user_state === 'producing') {
			return { ...base, status: 'producing', step: shownStep[row.phase] }
		}
		return { ...base, status: row.user_state }
	})
	const [phase, status] = phaseOf(host, workId, workRow)
	return {
		workId,
		phase,
		status,
		chapters,
		...(blockedChapterId ? { blockedChapterId } : {}),
		visual: null,
	}
}

export function runLog(host: SchedulerHost, workId: string): RunLogEntry[] {
	return host
		.all<{
			run_id: string
			kind: 'chapter' | 'image'
			ref: string
			status: string
			error_type: string | null
			error_message: string | null
			meta: string
		}>(
			`SELECT run_id, kind, ref, status, error_type, error_message, meta FROM run
		WHERE work_id = ? ORDER BY started_at, rowid`,
			workId,
		)
		.map((run) => {
			const meta = JSON.parse(run.meta) as {
				errorKind?: IssueKind
				stepKinds?: Record<string, IssueKind>
			}
			return {
				runId: run.run_id,
				kind: run.kind,
				ref: run.ref,
				status: run.status,
				errorType: run.error_type,
				errorMessage: run.error_message,
				errorKind: meta.errorKind ?? null,
				steps: host
					.all<{
						role: string
						purpose: string
						status: string
						error_type: string | null
						error_message: string | null
					}>(
						'SELECT role, purpose, status, error_type, error_message FROM run_step WHERE run_id = ? ORDER BY seq',
						run.run_id,
					)
					.map((step) => ({
						role: step.role,
						purpose: step.purpose,
						status: step.status,
						errorType: step.error_type,
						errorMessage: step.error_message,
						errorKind: meta.stepKinds?.[step.purpose] ?? null,
					})),
			}
		})
}

function failed(host: SchedulerHost, taskId: string) {
	return !!host.get(
		"SELECT 1 FROM task WHERE task_id = ? AND status = 'needs_attention'",
		taskId,
	)
}

function phaseOf(
	host: SchedulerHost,
	workId: string,
	workRow: { status: string; reason: PauseReason | null },
): [WorkPhase, ProductionSnapshot['status']] {
	if (workRow.reason === 'confirm_visual') return ['confirm-visual', 'confirm']
	if (workRow.reason === 'confirm_first') return ['confirm-first', 'confirm']
	if (workRow.status === 'done') return ['done', 'idle']
	if (workRow.reason === 'crashed') return ['producing', 'stopped']
	if (
		!host.get(
			"SELECT 1 FROM task WHERE work_id = ? AND kind = 'chapter'",
			workId,
		)
	) {
		return ['preview', 'idle']
	}
	return ['producing', workRow.status === 'paused' ? 'stopped' : 'producing']
}

/**
 * The chapter's creator-facing issue. The kind is machine-readable; the
 * detail is the raw backend text for the details disclosure only.
 */
function chapterIssue(
	host: SchedulerHost,
	row: {
		task_id: string
		placeholder: number
	},
): ProductionChapter['issue'] {
	const failure = host.get<{
		error_message: string | null
		error_type: string | null
		meta_kind: unknown
	}>(
		`SELECT r.error_message, r.error_type,
			json_extract(r.meta, '$.errorKind') AS meta_kind
		FROM run r
		JOIN task t ON t.task_id = json_extract(r.meta, '$.taskId')
		WHERE r.status = 'needs_attention' AND t.status = 'needs_attention'
			AND (t.task_id = ? OR t.task_id IN (SELECT depends_on FROM task_dep WHERE task_id = ?))
		ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
		row.task_id,
		row.task_id,
	)
	if (failure?.error_message) {
		return {
			kind: issueKindOf(failure.meta_kind) ?? legacyFailureKind(failure),
			detail: failure.error_message,
		}
	}
	if (row.placeholder) {
		const count =
			host.get<{ n: number }>(
				`SELECT COUNT(*) AS n FROM task_dep d JOIN task t ON t.task_id = d.depends_on
				JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
				WHERE d.task_id = ? AND a.status = 'placeholder'`,
				row.task_id,
			)?.n ?? 0
		const matting = host.get<{ error_message: string }>(
			`SELECT r.error_message FROM task_dep d JOIN task t ON t.task_id = d.depends_on
			JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
			JOIN run r ON r.run_id = t.run_id
			WHERE d.task_id = ? AND a.status = 'placeholder' AND r.error_type = 'matting_unavailable'
			LIMIT 1`,
			row.task_id,
		)
		return {
			kind: matting ? 'matting_unavailable' : 'placeholder',
			count,
			...(matting ? { detail: matting.error_message } : {}),
		}
	}
	const soft = stepIssueDetails(host, row.task_id)
	if (soft) return soft
	return undefined
}

/**
 * Soft issue fallback: the chapter is flagged but nothing failed hard —
 * the write/review step finished with leftovers (partial scene, surviving
 * review blockers, a missing ledger). The details ride the run meta of the
 * chapter's most recent run.
 */
function stepIssueDetails(
	host: SchedulerHost,
	taskId: string,
): ProductionChapter['issue'] {
	const row = host.get<{ meta: string }>(
		`SELECT meta FROM run WHERE kind = 'chapter' AND json_extract(meta, '$.taskId') = ?
		AND json_type(meta, '$.stepIssues') = 'object'
		ORDER BY started_at DESC, rowid DESC LIMIT 1`,
		taskId,
	)
	if (!row) return undefined
	const meta = JSON.parse(row.meta) as {
		stepIssues?: Record<string, string[]>
	}
	const details = Object.entries(meta.stepIssues ?? {}).flatMap(
		([purpose, issues]) => issues.map((detail) => `${purpose}: ${detail}`),
	)
	if (!details.length) return undefined
	return { kind: 'unknown', detail: details.join('\n') }
}
