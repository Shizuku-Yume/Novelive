/**
 * Agent-loop metric extraction for the evaluation harness: reads the
 * agent-runtime `agent_run`/`agent_event` tables (new pipeline only) and
 * derives the nullable agent metrics of spec §5. Everything here is
 * deterministic and offline.
 */
import type { DatabaseSync } from 'node:sqlite'
import {
	type AgentNullables,
	nullAgentMetrics,
	num,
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
 * Derives agent-loop metrics from agent_event rows of the given runs.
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
 * Unknown kinds are ignored, keeping this forward-compatible.
 */
export function agentMetricsFromEvents(
	db: DatabaseSync,
	runIds: readonly string[],
): AgentNullables {
	const result = nullAgentMetrics()
	if (runIds.length === 0) return result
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

	// firstPassRate is per run: numerator = runs whose first:true finish had
	// ok:true, denominator = runs having any first:true finish event.
	const runsFirstPass = new Set<string>()
	const runsWithFirstFinish = new Set<string>()
	let verifyAccepted = 0
	let verifyRejected = 0
	let repairTurns = 0
	const runsSeen = new Set<string>()
	const severities = { blocker: 0, major: 0, minor: 0 }
	let sawSeverity = false
	let fixFixed = 0
	let fixTotal = 0
	let reviewRounds = 0
	let visualFirst = 0
	let visualTotal = 0

	for (const row of rows) {
		if (row.kind === 'cache' || row.kind === 'model_attempt') continue
		const runId = text(row.run_id)
		if (runId !== null) runsSeen.add(runId)
		let payload: Record<string, unknown> = {}
		if (row.payload_json !== null) {
			try {
				const parsed: unknown = JSON.parse(String(row.payload_json))
				if (
					parsed !== null &&
					typeof parsed === 'object' &&
					!Array.isArray(parsed)
				)
					payload = { ...(parsed as Record<string, unknown>) }
			} catch {
				continue
			}
		}
		switch (text(row.kind)) {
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
				verifyAccepted +=
					typeof payload.accepted === 'number' ? payload.accepted : 0
				verifyRejected +=
					typeof payload.rejected === 'number' ? payload.rejected : 0
				break
			case 'repair':
				repairTurns += 1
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
				reviewRounds += 1
				break
			case 'verify_fix':
				fixTotal += 1
				if (payload.verdict === 'fixed') fixFixed += 1
				break
			case 'visual_audit':
				visualTotal += 1
				if (payload.firstPass === true) visualFirst += 1
				break
		}
	}

	if (runsWithFirstFinish.size > 0)
		result.firstPassRate = runsFirstPass.size / runsWithFirstFinish.size
	if (verifyAccepted + verifyRejected > 0)
		result.verifyRejectionRate =
			verifyRejected / (verifyAccepted + verifyRejected)
	if (runsSeen.size > 0) result.repairTurnsMean = repairTurns / runsSeen.size
	if (sawSeverity) result.reviewIssuesBySeverity = severities
	if (fixTotal > 0) result.revisionFixRate = fixFixed / fixTotal
	if (runsSeen.size > 0 && reviewRounds > 0)
		result.reviewRoundsMean = reviewRounds / runsSeen.size
	if (visualTotal > 0)
		result.visualAuditFirstPassRate = visualFirst / visualTotal
	return result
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
