import { createHash, randomUUID } from 'node:crypto'
import type { CommandInput, CommandOutput } from '../../contract'
import type { Project } from '../../project'

type HistoryEntry = CommandOutput<'editor.history'>['entries'][number]
type Change = Omit<HistoryEntry, 'id' | 'at'>

/**
 * Per-resource edit locks (spec §4.9, audit R13): every lock slot is one
 * chain of dependent operations, keyed `project.root:resource`. Editing
 * operations take the locks of exactly the resources they touch —
 * `chapter:<id>` for chapter/scene edits, `asset:<id>` for asset
 * replacement, `settings:<workId>` for work settings — so a long Agent
 * rewrite of one chapter no longer queues line edits of another behind it.
 *
 * The whole-project lock is `project`: acquiring it waits for every
 * resource chain to drain, and while held it blocks every new edit. Only
 * shutdown and whole-project reads use it.
 *
 * Two operations on the same resource still serialize strictly, and the
 * stale-revision checks layered on top remain the final correctness gate
 * for anything the lock granularity does not cover.
 */
const queues = new Map<string, Promise<unknown>>()

function lockKey(project: Project, resource: string) {
	return `${project.root}:${resource}`
}

function enqueue(key: string) {
	const prior = queues.get(key) ?? Promise.resolve()
	const { promise: held, resolve: release } = Promise.withResolvers<void>()
	const chain = prior.catch(() => {}).then(() => held)
	queues.set(key, chain)
	void chain.finally(() => {
		if (queues.get(key) === chain) queues.delete(key)
	})
	return prior.catch(() => {}).then(() => release)
}

function projectWideKeys(project: Project): string[] {
	const prefix = `${project.root}:`
	const keys: string[] = []
	for (const key of queues.keys())
		if (key.startsWith(prefix) && key !== lockKey(project, 'project'))
			keys.push(key)
	keys.sort()
	return [lockKey(project, 'project'), ...keys]
}

/**
 * Runs `run` while holding the single-flight lock of one project resource,
 * or — with an array — of several resources at once. Multi-resource
 * acquisition is ordered by key, so concurrent operations locking overlapping
 * sets cannot deadlock. `'project'` is the whole-project lock: it acquires
 * first in the sorted order and chains behind every resource queue active at
 * call time, so it runs only after in-flight edits drain; new edits starting
 * afterwards queue behind it.
 */
export function withResourceLock<T>(
	project: Project,
	resources: string | readonly string[],
	run: () => Promise<T>,
): Promise<T> {
	const names = Array.isArray(resources)
		? [...new Set(resources as readonly string[])].sort()
		: [resources as string]
	const keys = names.includes('project')
		? projectWideKeys(project)
		: names.map((name) => lockKey(project, name))
	return (async function acquire(index: number): Promise<T> {
		if (index >= keys.length) return run()
		const release = await enqueue(keys[index])
		try {
			return await acquire(index + 1)
		} finally {
			release()
		}
	})(0)
}

/** Project-wide edit lock; see `withResourceLock`. */
export function withProjectEdits<T>(project: Project, run: () => Promise<T>) {
	return withResourceLock(project, 'project', run)
}

export function contentRevision(value: unknown) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function chapterHistoryHead(
	project: Project,
	workId: string,
	chapterId: string,
) {
	return project.database
		.prepare(
			`SELECT history_id FROM history
			WHERE work_id = ? AND chapter_id = ? AND (scene_id IS NOT NULL OR kind = 'resolve-mark')
			ORDER BY rowid DESC LIMIT 1`,
		)
		.get(workId, chapterId)?.history_id
}

export function listHistory(
	project: Project,
	query: CommandInput<'editor.history'>,
): CommandOutput<'editor.history'> {
	const { workId, chapterId } = query
	const queryRows = project.database.prepare(
		`SELECT history_id, at, origin, kind, chapter_id, scene_id, line_id,
			asset_id, previous, next FROM history WHERE work_id = ?
			${chapterId === undefined ? '' : 'AND chapter_id = ?'}
			ORDER BY at DESC, rowid DESC`,
	)
	const entries = queryRows
		.all(...(chapterId === undefined ? [workId] : [workId, chapterId]))
		.map((row) => {
			const { chapter_id, scene_id, line_id, asset_id } = row
			return {
				id: String(row.history_id),
				at: new Date(Number(row.at)).toISOString(),
				origin: row.origin as HistoryEntry['origin'],
				kind: String(row.kind),
				...(chapter_id === null ? {} : { chapterId: String(chapter_id) }),
				...(scene_id === null ? {} : { sceneId: String(scene_id) }),
				...(line_id === null ? {} : { lineId: String(line_id) }),
				...(asset_id === null ? {} : { assetId: String(asset_id) }),
				previous:
					row.previous === null ? null : JSON.parse(String(row.previous)),
				next: row.next === null ? null : JSON.parse(String(row.next)),
			}
		})
	return { entries }
}

export function recordHistory(
	project: Project,
	workId: string,
	change: Change,
) {
	const id = randomUUID()
	project.database
		.prepare(
			`INSERT INTO history (history_id, work_id, at, origin, kind,
				chapter_id, scene_id, line_id, asset_id, previous, next)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			id,
			workId,
			Date.now(),
			change.origin,
			change.kind,
			change.chapterId ?? null,
			change.sceneId ?? null,
			change.lineId ?? null,
			change.assetId ?? null,
			JSON.stringify(change.previous),
			JSON.stringify(change.next),
		)
	return id
}

/**
 * Atomic file+database write with the database as the source of truth.
 *
 * Phase 1 commits the write intent — path and full new content — together
 * with the bookkeeping `record()` performs, in a single SQLite transaction.
 * Phase 2 materializes the file; phase 3 clears the intent. A crash or a
 * failed file write after the commit leaves the intent row behind, and
 * `reconcileAuditedWrites` at project open materializes the file from it.
 * Because the content rides in the committed database row, the file can
 * never end up ahead of the database and no rollback is ever needed.
 */
export async function writeAuditedFile(
	project: Project,
	path: string,
	after: string,
	record: () => string,
) {
	const db = project.database
	const intentId = randomUUID()
	db.exec('BEGIN')
	let result: string
	try {
		db.prepare(
			'INSERT INTO file_write_intent (intent_id, path, content, created_at) VALUES (?, ?, ?, ?)',
		).run(intentId, path, after, Date.now())
		result = record()
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
	await project.writeFile(path, after)
	// A failed or interrupted write leaves the intent row behind on
	// purpose: the committed database state is the truth and the next
	// project open materializes the file from it.
	db.prepare('DELETE FROM file_write_intent WHERE intent_id = ?').run(intentId)
	return result
}

/**
 * Startup reconciliation for audited writes (audit R13): rows left in
 * `file_write_intent` are writes whose database half committed but whose
 * file half never completed — a crash or a failed write between the two.
 * The database is the source of truth and the row carries the full content,
 * so materializing the file is always safe, even when the file write did
 * land before the crash: the content is identical. Intents apply newest
 * last per path; the rows are deleted as they materialize, so a failure
 * here leaves the remaining rows for the next open.
 */
export async function reconcileAuditedWrites(project: Project) {
	const rows = project.database
		.prepare(
			'SELECT intent_id, path, content FROM file_write_intent ORDER BY created_at, rowid',
		)
		.all() as { intent_id: string; path: string; content: string }[]
	for (const row of rows) {
		await project.writeFile(row.path, row.content)
		project.database
			.prepare('DELETE FROM file_write_intent WHERE intent_id = ?')
			.run(row.intent_id)
	}
	return rows.length
}
