import { DatabaseSync } from 'node:sqlite'
import { parseScript } from '@novelive/format/script'
import type { Call } from '../fixtures/v8-w2/recording'
import { projectDatabase } from './evidence'
import { requireFact } from './real-wire'

type Draft = { titles: string; ranges: string; text: string }
type Round = {
	read?: Draft
	verdict?: 'pass' | 'revise'
	issues?: number
	fixes?: number
}

// 比较审稿实际读取的稿件与停机时的正式稿。原文、行号和修改意见只在内存中参与比较。
function projection(sources: string[]): Draft {
	const scenes = sources.flatMap((source) => parseScript(source).scenes)
	return {
		titles: JSON.stringify(scenes.map((s) => s.title)),
		ranges: JSON.stringify(scenes.map((s) => [s.source.from, s.source.to])),
		text: JSON.stringify(
			scenes.map((s) =>
				s.lines
					.filter((line) => line.type !== 'action')
					.map(({ id: _id, line: _line, col: _col, ...body }) => body),
			),
		),
	}
}

export async function reviewAudit(root: string, call: Call, workId: string) {
	const { firstChapterId } = await call('workflow.outline.get', { workId })
	requireFact(firstChapterId, '没有可核对的改编章节。')
	const file = projectDatabase(root)
	requireFact(file, '未找到临时工程数据库。')
	const db = new DatabaseSync(file, { readOnly: true })
	const rounds = new Map<string, Round>()
	try {
		const rows = db.prepare(`SELECT e.execution_id, e.content_json
			FROM session_entry e JOIN session s USING(session_id)
			WHERE s.work_id=? AND s.role='reviewer' AND s.anchor_id=? AND e.kind='tool'
			ORDER BY e.created_at, e.seq`)
		for (const row of rows.iterate(workId, firstChapterId)) {
			const { message } = JSON.parse(String(row.content_json))
			const d = message.details
			if (!d?.ok || d.chapterId !== firstChapterId) continue
			const key = String(row.execution_id)
			let round = rounds.get(key)
			if (!round) {
				round = {}
				rounds.set(key, round)
			}
			if (
				message.toolName === 'script_read_chapter' &&
				d.returnedCount === d.sceneCount
			)
				round.read = projection(
					d.scenes.map((s: { source: string }) => s.source),
				)
			if (message.toolName === 'review_submit') {
				round.verdict = d.record.verdict === 'pass' ? 'pass' : 'revise'
				round.issues = d.record.issues.length
			}
			if (message.toolName === 'review_return_to_writer')
				round.fixes = d.requiredFixes.length
		}
	} finally {
		db.close()
	}
	if (!rounds.size) return []
	const { chapter } = await call('editor.snapshot', {
		workId,
		chapterId: firstChapterId,
	})
	const current = projection(chapter.scenes.map((s) => s.nvs))
	const ordered = [...rounds.values()]
	return ordered.map(({ read, verdict, issues, fixes }, index) => {
		const next =
			index + 1 === ordered.length ? current : ordered[index + 1].read
		return {
			verdict,
			issues,
			fixes,
			changed:
				read && next
					? {
							titles: read.titles !== next.titles,
							ranges: read.ranges !== next.ranges,
							text: read.text !== next.text,
						}
					: null,
		}
	})
}
