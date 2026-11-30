/**
 * Agent-loop metric extraction for the evaluation harness: reads the
 * agent-runtime `agent_run`/`agent_event` tables (new pipeline only) and
 * derives the nullable agent metrics of spec §5. Everything here is
 * deterministic and offline.
 */
import type { DatabaseSync } from 'node:sqlite'
import {
	type AgentCounts,
	emptyAgentCounts,
	type SqlValue,
	text,
} from './metrics-aggregate'
import type { ReportStage } from './types'

/* ------------------------------------------------------------------ *
 * agent_run / agent_event extraction (new pipeline only)
 * ------------------------------------------------------------------ */

export function tableExists(db: DatabaseSync, name: string): boolean {
	return (
		db
			.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(name) !== undefined
	)
}

/**
 * Extracts the raw counts behind the nullable agent metrics from
 * agent_event rows of the given runs. Returns counts rather than ratios so
 * cross-bucket aggregation can sum numerators and denominators before
 * deriving pooled rates — finalized per-bucket rates cannot be weighted
 * correctly after the fact (spec finding F9).
 *
 * Event kinds consumed (written by the agent kernel, spec §2.6):
 * - `finish`        payload `{ ok: boolean, first: boolean }` — one per finish
 *                   submission; `first` marks the first submission of a run
 * - `verify`        payload `{ accepted: number, rejected: number }` — verify
 *                   verdict counts per finish submission
 * - `repair`        one row per repair turn (schema-invalid or verify-rejected
 *                   resubmission)
 * - `review_issue`  payload `{ severity: 'blocker'|'major'|'minor' }`
 * - `review_round`  one row per re-review round
 * - `verify_fix`    payload `{ verdict: 'fixed'|'not_fixed'|'regressed' }`
 * - `visual_audit`  payload `{ firstPass: boolean }`
 *
 * Unknown kinds are skipped, keeping this forward-compatible; an unreadable
 * payload row is a corrupted database and propagates as an error rather
 * than silently vanishing from the counts.
 */
export function agentCountsFromEvents(
	db: DatabaseSync,
	runIds: readonly string[],
): {
	counts: AgentCounts
	severities: { blocker: number; major: number; minor: number } | null
} {
	const counts = emptyAgentCounts()
	const severities = { blocker: 0, major: 0, minor: 0 }
	let sawSeverity = false
	if (runIds.length === 0) return { counts, severities: null }
	const marks = runIds.map(() => '?').join(',')
	const rows = db
		.prepare(
			`SELECT run_id, kind, payload_json FROM agent_event WHERE run_id IN (${marks}) ORDER BY run_id, seq`,
		)
		.all(...runIds) as unknown as {
		run_id: SqlValue
		kind: SqlValue
		payload_json: SqlValue
	}[]

	const runsFirstPass = new Set<string>()
	const runsWithFirstFinish = new Set<string>()
	const runsSeen = new Set<string>()

	for (const row of rows) {
		const kind = text(row.kind)
		if (kind === 'cache' || kind === 'model_attempt') continue
		const runId = text(row.run_id)
		if (runId !== null) runsSeen.add(runId)
		let payload: Record<string, unknown> = {}
		if (row.payload_json !== null) {
			let parsed: unknown
			try {
				parsed = JSON.parse(String(row.payload_json))
			} catch (error) {
				// A corrupt payload row means the database itself is broken;
				// surface the SyntaxError with context instead of dropping the
				// row from the counts.
				if (!(error instanceof SyntaxError)) throw error
				throw new Error(
					`agent_event payload of run ${runId ?? '?'} is not valid JSON: ` +
						error.message,
				)
			}
			if (
				parsed !== null &&
				typeof parsed === 'object' &&
				!Array.isArray(parsed)
			)
				payload = { ...(parsed as Record<string, unknown>) }
		}
		switch (kind) {
			case 'finish': {
				if (payload.first === true) {
					if (runId !== null) {
						runsWithFirstFinish.add(runId)
						if (payload.ok === true) runsFirstPass.add(runId)
					}
				}
				break
			}
			case 'verify':
				counts.verifyAccepted +=
					typeof payload.accepted === 'number' ? payload.accepted : 0
				counts.verifyRejected +=
					typeof payload.rejected === 'number' ? payload.rejected : 0
				break
			case 'repair':
				counts.repairTurns += 1
				break
			case 'review_issue':
				if (
					payload.severity === 'blocker' ||
					payload.severity === 'major' ||
					payload.severity === 'minor'
				) {
					severities[payload.severity] += 1
					sawSeverity = true
				}
				break
			case 'review_round':
				counts.reviewRounds += 1
				break
			case 'verify_fix':
				counts.fixTotal += 1
				if (payload.verdict === 'fixed') counts.fixFixed += 1
				break
			case 'visual_audit':
				counts.visualTotal += 1
				if (payload.firstPass === true) counts.visualFirst += 1
				break
		}
	}

	counts.firstPassRuns = runsFirstPass.size
	counts.finishRuns = runsWithFirstFinish.size
	counts.runs = runsSeen.size
	return { counts, severities: sawSeverity ? severities : null }
}

export function agentStageToReport(stage: string | null): ReportStage | null {
	switch (stage) {
		case 'preview':
			return 'preview'
		case 'synthesis':
		case 'synthesize':
			return 'synthesis'
		case 'writing':
		case 'write':
			return 'writing'
		case 'review':
			return 'review'
		case 'art':
		case 'stage':
		case 'draw':
			return 'art'
		default:
			return null
	}
}
