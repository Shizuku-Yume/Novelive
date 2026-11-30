import type { AgentTool } from '@earendil-works/pi-agent-core'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import {
	listAgentRunStages,
	listAgentRuns,
	readAgentRun,
} from '../../agent/trace'
import { requireChapter } from './lookup'
import type { ReadToolsOptions } from './options'
import {
	decodeCursor,
	defaultLimit,
	encodeCursor,
	inline,
	maximumLimit,
	page,
} from './paging'
import { notFound, toolText } from './respond'

/* ---- read_trace ---- */

export function readTraceTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: opt(str()),
		stage: opt(str()),
		workflowId: opt(str()),
		runId: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'read_trace',
		label: 'read_trace',
		description:
			'Read agent run records: which prompt version ran for a chapter/stage, its turns, tool calls, token usage, and outcome (ok/partial/escalated/interrupted). ' +
			'Use it to explain what production actually did — why a scene turned out the way it did, what a failure cost, which tools were called. ' +
			'Pass runId for event detail or workflowId to find related runs across stages. Use the returned cursor to continue either list. Not for content questions (use read_script/read_source).',
		parameters,
		async execute(_id, { chapterId, stage, workflowId, runId, cursor, limit }) {
			const { project, workId } = options
			const db = project.database
			if (runId !== undefined) {
				// The run list prints 8-char prefixes, so the model quotes prefixes
				// back: exact match first, then a prefix lookup. One collision is
				// one too many — the error names the colliding ids so the model can
				// re-ask with a longer prefix or the full id.
				let detail = readAgentRun(db, workId, runId)
				if (!detail) {
					// Kernel and kernel-recorded runs write agent_run rows, so the single selected
					// column is always a string (same row-typing convention as trace.ts).
					const rows = db
						.prepare(
							'SELECT run_id FROM agent_run WHERE work_id = ? AND run_id LIKE ? ORDER BY started_at DESC',
						)
						.all(workId, `${runId}%`) as { run_id: string }[]
					const matches = rows.map((row) => row.run_id)
					if (matches.length === 1)
						detail = readAgentRun(db, workId, matches[0])
					else if (matches.length > 1)
						throw new Error(
							`run id prefix "${runId}" is ambiguous: ${matches
								.slice(0, 5)
								.join(
									', ',
								)}${matches.length > 5 ? `, … (${matches.length} matches)` : ''} — pass more characters of the id`,
						)
				}
				if (!detail) {
					const recent = listAgentRuns(db, { workId, pageSize: 5 }).runs.map(
						(run) => run.runId,
					)
					throw notFound('agent run', runId, recent)
				}
				const { summary, stats, events } = detail
				const lines = [
					`run ${summary.runId} (${summary.stage}${summary.chapterId ? ` ${summary.chapterId}` : ''}${summary.sceneId ? ` scene ${summary.sceneId}` : ''}${summary.assetId ? ` asset ${summary.assetId}` : ''})`,
					`workflow ${summary.workflowId}${summary.parentRunId ? `, parent ${summary.parentRunId}` : ''}${summary.reusedFromRunId ? `, reused from ${summary.reusedFromRunId}` : ''}`,
					`prompt ${summary.promptId}@${summary.promptVersion}, role ${summary.role}, model ${summary.model}, status ${summary.status}${summary.reason ? ` — ${inline(summary.reason, 120)}` : ''}`,
					`turns ${stats.turns}, tool calls ${stats.toolCalls}, verify rejections ${stats.verifyRejections}${stats.retries ? `, retries ${stats.retries}` : ''}${stats.compactions ? `, compactions ${stats.compactions}` : ''}${summary.unresolvedCount ? `, unresolved items ${summary.unresolvedCount}` : ''}`,
				]
				if (summary.usage)
					lines.push(
						`usage: in ${summary.usage.input}, out ${summary.usage.output}, cache read ${summary.usage.cacheRead}, cache write ${summary.usage.cacheWrite}`,
					)
				const { items, cursor: next } = page(
					events,
					cursor,
					limit ?? maximumLimit,
				)
				for (const event of items) {
					const payload = event.payload as Record<string, unknown>
					let detailText = ''
					if (event.kind === 'request')
						detailText = `turn ${payload.turn ?? '?'} in ${payload.input ?? '?'}, out ${payload.output ?? '?'}, cache ${payload.cacheRead ?? 0}/${payload.cacheWrite ?? 0}${payload.stopReason ? ` (${String(payload.stopReason)})` : ''}`
					else if (event.kind === 'model_attempt')
						detailText = `attempt ${payload.attempt}: ${payload.status}${payload.httpStatus ? ` (HTTP ${payload.httpStatus})` : ''}${payload.firstTokenMs != null ? `, first token ${payload.firstTokenMs}ms` : ''}`
					else if (event.kind === 'cache')
						detailText = `${payload.decision}: ${payload.reason}`
					else if (event.kind === 'tool_call')
						detailText = `${String(payload.tool ?? '?')}(${inline(String(payload.args ?? ''), 80)})`
					else if (event.kind === 'tool_result')
						detailText = `${String(payload.tool ?? '')}${payload.isError ? ' ERROR' : ''}${typeof payload.durationMs === 'number' ? ` ${Math.round(payload.durationMs)}ms` : ''}`
					else if (event.kind === 'verify') {
						const rejected = Array.isArray(payload.rejected)
							? payload.rejected
							: []
						detailText = rejected.length
							? `rejected: ${rejected
									.slice(0, 3)
									.map((item) =>
										inline(
											String((item as { reason?: unknown }).reason ?? ''),
											60,
										),
									)
									.join('; ')}`
							: 'all items accepted'
					} else if (event.kind === 'budget')
						detailText = `${payload.remaining ?? '?'} turns remaining`
					else if (event.kind === 'retry')
						detailText = `attempt ${payload.attempt ?? '?'}: ${inline(String(payload.reason ?? ''), 80)}`
					else if (event.kind === 'compact' || event.kind === 'error')
						detailText = inline(
							String(payload.reason ?? payload.message ?? ''),
							100,
						)
					lines.push(`  ${event.seq}. ${event.kind} ${detailText}`.trimEnd())
				}
				if (next) lines.push(`  more events — call again with cursor "${next}"`)
				return toolText(lines.join('\n'))
			}
			if (chapterId !== undefined) await requireChapter(options, chapterId)
			// The cursor encodes the page index directly: run pages are small and
			// the model only ever pages forward, so offset math would add nothing.
			const pageIndex = decodeCursor(cursor)
			const pageSize = Math.max(
				1,
				Math.min(limit ?? defaultLimit, maximumLimit),
			)
			const result = listAgentRuns(db, {
				workId,
				...(chapterId !== undefined ? { chapterId } : {}),
				...(stage !== undefined ? { stage } : {}),
				...(workflowId !== undefined ? { workflowId } : {}),
				page: pageIndex,
				pageSize,
			})
			if (!result.runs.length) {
				if (pageIndex > 0)
					return toolText('No more runs — the earlier page was the last one.')
				const stages = listAgentRunStages(db, workId)
				return toolText(
					`No agent runs recorded${chapterId ? ` for ${chapterId}` : ''}${stage ? ` at stage ${stage}` : ''}.` +
						(stages.length
							? ` Stages present in this work: ${stages.join(', ')}.`
							: ' Runs appear once production has run a stage with the new journal; older runs have no trace.'),
				)
			}
			const lines = result.runs.map((run) => {
				const when = new Date(run.startedAt)
					.toISOString()
					.slice(0, 16)
					.replace('T', ' ')
				const duration = run.endedAt
					? ` ${Math.round((run.endedAt - run.startedAt) / 1000)}s`
					: ''
				const where = [
					run.chapterId,
					run.sceneId ? `scene ${run.sceneId}` : null,
					run.assetId ? `asset ${run.assetId}` : null,
				]
					.filter(Boolean)
					.join(' ')
				return `- [${when}${duration}] ${run.runId.slice(0, 8)} ${run.stage}${where ? ` ${where}` : ''}: ${run.promptId}@${run.promptVersion} on ${run.model} → ${run.status}${run.reason ? ` (${inline(run.reason, 80)})` : ''}`
			})
			if (result.hasMore)
				lines.push(
					`more runs (${result.total} total) — call again with cursor "${encodeCursor(pageIndex + 1)}"`,
				)
			lines.push(
				'Pass a runId for event detail — the 8-char prefix above is enough unless several runs share it.',
			)
			return toolText(lines.join('\n'))
		},
	}
}
