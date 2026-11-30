import type { AgentTool } from '@earendil-works/pi-agent-core'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { requireChapter } from './lookup'
import type { ReadToolsOptions } from './options'
import { inline, maximumLimit, page } from './paging'
import { toolText } from './respond'

/* ---- diff_versions ---- */

export function diffVersionsTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({
		chapterId: opt(str()),
		cursor: opt(str()),
		limit: opt(int({ minimum: 1, maximum: maximumLimit })),
	})
	return {
		name: 'diff_versions',
		label: 'diff_versions',
		description:
			'Show the edit history of this work — what changed, when, and by whom (creator, agent, undo): line edits, rule changes, mark decisions, image regenerations. ' +
			'Use it when the creator asks what changed recently or why a scene reads differently. ' +
			'Each entry carries before/after content; page with the cursor.',
		parameters,
		async execute(_id, { chapterId, cursor, limit }) {
			const { project, workId } = options
			if (chapterId !== undefined) await requireChapter(options, chapterId)
			const rows = project.database
				.prepare(
					`SELECT history_id AS id, at, origin, kind, chapter_id AS chapterId, scene_id AS sceneId,
						line_id AS lineId, asset_id AS assetId, previous, next FROM history
					 WHERE work_id = ? ${chapterId === undefined ? '' : 'AND chapter_id = ?'}
					 ORDER BY at DESC, rowid DESC`,
				)
				.all(
					...(chapterId === undefined ? [workId] : [workId, chapterId]),
				) as unknown as {
				id: string
				at: number
				origin: string
				kind: string
				chapterId: string | null
				sceneId: string | null
				lineId: string | null
				assetId: string | null
				previous: string | null
				next: string | null
			}[]
			if (!rows.length)
				return toolText(
					`No edit history${chapterId ? ` for ${chapterId}` : ''} yet — nothing has been edited since import.`,
				)
			const { items, cursor: next } = page(rows, cursor, limit)
			const lines = items.map((row) => {
				const when = new Date(Number(row.at))
					.toISOString()
					.slice(0, 16)
					.replace('T', ' ')
				const where = [
					row.chapterId,
					row.sceneId ? `scene ${row.sceneId}` : null,
					row.lineId ? `line #${row.lineId}` : null,
					row.assetId ? `asset ${row.assetId}` : null,
				]
					.filter(Boolean)
					.join(' ')
				const parse = (raw: string | null): string => {
					if (raw === null) return '∅'
					// History rows store JSON.stringify payloads (editor/history/storage recordHistory);
					// corrupt rows surface as a thrown SyntaxError rather than a silent fallback.
					const value = JSON.parse(raw) as unknown
					if (typeof value === 'string') return inline(value, 100)
					return inline(JSON.stringify(value), 100)
				}
				return `- [${when}] ${row.kind} by ${row.origin}${where ? ` @ ${where}` : ''}: ${parse(row.previous)} → ${parse(row.next)}`
			})
			if (next) lines.push(`more entries — call again with cursor "${next}"`)
			return toolText(lines.join('\n'))
		},
	}
}
