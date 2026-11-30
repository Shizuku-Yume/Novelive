import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj } from '@earendil-works/pi-schema'
import { workContext } from './lookup'
import type { ReadToolsOptions } from './options'
import { inline } from './paging'
import { toolText } from './respond'

/* ---- get_work_overview ---- */

export function getWorkOverviewTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({})
	return {
		name: 'get_work_overview',
		label: 'get_work_overview',
		description:
			'Work structure at a glance: volumes, chapters with production status, flags and asset counts. ' +
			'Call this first when the question is about the work as a whole or when you need chapter ids; ' +
			'do not call it repeatedly within one task — the structure does not change mid-conversation.',
		parameters,
		async execute() {
			const { project, workId } = options
			const context = await workContext(options)
			const rows = project.database
				.prepare(
					`SELECT chapter_id AS chapterId, user_state AS state, flagged, placeholder
					 FROM chapter WHERE work_id = ? ORDER BY ord`,
				)
				.all(workId) as unknown as {
				chapterId: string
				state: string
				flagged: number
				placeholder: number
			}[]
			const byChapter = new Map(rows.map((row) => [row.chapterId, row]))
			const assets = project.database
				.prepare(
					`SELECT status, COUNT(*) AS n FROM asset WHERE work_id = ? GROUP BY status`,
				)
				.all(workId) as unknown as { status: string; n: number }[]
			const workRow = project.database
				.prepare(
					'SELECT status, pause_reason AS pauseReason FROM work WHERE work_id = ?',
				)
				.get(workId) as
				| { status: string; pauseReason: string | null }
				| undefined
			const lines: string[] = []
			lines.push(
				`work ${workId} (${context.chapterIds.length} chapters, production ${workRow?.status ?? 'unknown'}${workRow?.pauseReason ? `, paused: ${workRow.pauseReason}` : ''})`,
			)
			for (const chapterId of context.chapterIds) {
				const row = byChapter.get(chapterId)
				const title = context.chapterTitles.get(chapterId)
				const flags: string[] = []
				if (row?.flagged) flags.push('FLAGGED(needs attention)')
				if (row?.placeholder)
					flags.push(`${row.placeholder} placeholder image(s)`)
				lines.push(
					`- ${chapterId}${title ? ` "${inline(title, 60)}"` : ''}: ${row?.state ?? 'waiting'}${flags.length ? ` — ${flags.join(', ')}` : ''}`,
				)
			}
			if (assets.length)
				lines.push(
					`assets: ${assets.map((row) => `${row.status}×${row.n}`).join(', ')}`,
				)
			lines.push(
				'Use read_script/read_source/search_source with the chapter ids above for content; get_production_issues for failure details.',
			)
			return toolText(lines.join('\n'))
		},
	}
}
