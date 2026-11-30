import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj } from '@earendil-works/pi-schema'
import type { ReadToolsOptions } from './options'
import { inline } from './paging'
import { toolText } from './respond'

/* ---- get_production_issues ---- */

export function getProductionIssuesTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({})
	return {
		name: 'get_production_issues',
		label: 'get_production_issues',
		description:
			'Current production problems: chapters flagged as needing attention with their failure kind, placeholder/failed/stale assets, and interrupted runs. ' +
			'Use it when the creator asks why production stopped, what failed, or what needs attention. ' +
			'Do not use it for chapter content questions.',
		parameters,
		async execute() {
			const { project, workId } = options
			const lines: string[] = []
			const chapters = project.database
				.prepare(
					`SELECT c.chapter_id AS chapterId, c.flagged, c.placeholder, c.user_state AS state,
						t.status AS taskStatus, t.task_id AS taskId
					 FROM chapter c JOIN task t ON t.work_id = c.work_id AND t.kind = 'chapter' AND t.ref_id = c.chapter_id
					 WHERE c.work_id = ? AND (c.flagged = 1 OR c.placeholder > 0 OR t.status IN ('needs_attention','interrupted'))
					 ORDER BY c.ord`,
				)
				.all(workId) as unknown as {
				chapterId: string
				flagged: number
				placeholder: number
				state: string
				taskStatus: string
				taskId: string
			}[]
			for (const row of chapters) {
				const failure = project.database
					.prepare(
						`SELECT r.error_type AS errorType, r.error_message AS errorMessage,
							json_extract(r.meta, '$.errorKind') AS errorKind
						 FROM run r JOIN task t ON t.task_id = json_extract(r.meta, '$.taskId')
						 WHERE r.status = 'needs_attention' AND (t.task_id = ? OR t.task_id IN (SELECT depends_on FROM task_dep WHERE task_id = ?))
						 ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`,
					)
					.get(row.taskId, row.taskId) as
					| {
							errorType: string | null
							errorMessage: string | null
							errorKind: string | null
					  }
					| undefined
				const parts = [`- ${row.chapterId}: ${row.taskStatus}`]
				if (failure?.errorKind || failure?.errorType)
					parts.push(
						`failure ${String(failure.errorKind ?? failure.errorType)}`,
					)
				if (failure?.errorMessage)
					parts.push(`— ${inline(failure.errorMessage, 140)}`)
				if (row.placeholder)
					parts.push(`(${row.placeholder} placeholder image(s))`)
				lines.push(parts.join(' '))
			}
			const assets = project.database
				.prepare(
					`SELECT asset_key AS assetKey, status FROM asset
					 WHERE work_id = ? AND status IN ('placeholder', 'failed', 'stale') ORDER BY asset_key`,
				)
				.all(workId) as unknown as { assetKey: string; status: string }[]
			for (const asset of assets)
				lines.push(`- asset ${asset.assetKey}: ${asset.status}`)
			if (!lines.length)
				return toolText(
					'No production issues right now: no flagged chapters, no placeholder or failed assets. Check get_work_overview for overall progress.',
				)
			lines.push(
				'read_trace can show the agent runs behind a chapter failure; propose_redo_chapter / propose_redraw_image are the fix proposals.',
			)
			return toolText(lines.join('\n'))
		},
	}
}
