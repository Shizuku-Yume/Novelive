import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AssetRegistry } from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import { isFsError } from '../../fs-error'
import type { Profile } from '../../pipeline/postprocess'
import type { Project } from '../../project'

type HistoryEntry = CommandOutput<'editor.history'>['entries'][number]
type Change = Omit<HistoryEntry, 'id' | 'at'>

/**
 * Per-resource edit locks (spec §4.9, audit R13): every lock slot is one
 * chain of dependent operations, keyed `project.root:resource`. Editing
 * operations take the locks of exactly the resources they touch —
 * `chapter:<id>` for chapter/scene edits, `asset:<id>` for asset
 * replacement, `settings:<workId>` for work settings, `bible` for series-wide
 * bible proposal applications — so a long Agent rewrite of one chapter no
 * longer queues edits of unrelated chapters, assets, or the bible behind it.
 *
 * Shutdown uses `drainResourceLocks` to wait for in-flight resource locks to
 * settle before closing the project database without imposing a global lock.
 *
 * Two operations on the same resource still serialize strictly, and the
 * stale-revision checks layered on top remain the final correctness gate
 * for anything the lock granularity does not cover.
 */
const queues = new Map<string, Promise<unknown>>()
export const artRegistryResource = 'art-registry'

type RedrawUpdate =
	| { kind: 'registry'; assetId: string; imagePath: string }
	| { kind: 'profile'; imagePath: string; profile: Profile }

const redrawUpdatePrefix = 'redraw-update\n'

export function encodeRedrawUpdate(update: RedrawUpdate) {
	return redrawUpdatePrefix + JSON.stringify(update)
}

function lockKey(project: Project, resource: string) {
	return `${project.root}:${resource}`
}

function enqueue(key: string) {
	const prior = queues.get(key) ?? Promise.resolve()
	// `reject` is never captured, so `held` cannot reject and every chain link
	// is settlement-only; no link needs a rejection handler. A holder's own
	// failure propagates to its caller through the withResourceLock promise,
	// never through this queue.
	const { promise: held, resolve: release } = Promise.withResolvers<void>()
	const chain = prior.then(() => held)
	queues.set(key, chain)
	void chain.finally(() => {
		if (queues.get(key) === chain) queues.delete(key)
	})
	return prior.then(() => release)
}

/**
 * Runs `run` while holding the single-flight lock of one project resource,
 * or — with an array — of several resources at once. Multi-resource
 * acquisition is ordered by key, so concurrent operations locking overlapping
 * sets cannot deadlock.
 */
export function withResourceLock<T>(
	project: Project,
	resources: string | readonly string[],
	run: () => Promise<T>,
): Promise<T> {
	const names = Array.isArray(resources)
		? [...new Set(resources as readonly string[])].sort()
		: [resources as string]
	const keys = names.map((name) => lockKey(project, name))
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

/**
 * Waits for every in-flight and queued per-resource lock on `project` to
 * settle before closing the project database.
 */
export async function drainResourceLocks(project: Project): Promise<void> {
	const prefix = `${project.root}:`
	while (true) {
		const active: Promise<unknown>[] = []
		for (const [key, chain] of queues)
			if (key.startsWith(prefix)) active.push(chain)
		if (!active.length) return
		await Promise.allSettled(active)
	}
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
	return writeAuditedFiles(project, [[path, after]], record)
}

export async function writeAuditedFiles<T>(
	project: Project,
	files: Iterable<readonly [string, string | Uint8Array]>,
	record: () => T,
	ownerOnly = false,
) {
	if (ownerOnly) await reconcileAuditedWrites(project, undefined, true)
	const db = project.database
	const intents = [...new Map(files)].map(([path, content]) => ({
		id: randomUUID(),
		path,
		content,
		ownerOnly: Number(ownerOnly),
	}))
	const current = latestIntent(db)
	const insert = db.prepare(
		'INSERT INTO file_write_intent (intent_id, path, content, created_at, owner_only) VALUES (?, ?, ?, ?, ?)',
	)
	for (;;) {
		const attempt = auditedTransaction(db, () => {
			const pending = intents.flatMap(({ path }) => {
				const row = current.get(path) as Intent | undefined
				return row ? [row] : []
			})
			if (pending.length) return { status: 'pending' as const, pending }
			for (const { id, path, content } of intents)
				insert.run(id, path, content, Date.now(), Number(ownerOnly))
			return { status: 'committed' as const, result: record() }
		})
		if (attempt.status === 'committed') {
			for (const intent of intents) await materializeIntent(project, intent)
			return attempt.result
		}
		for (const intent of attempt.pending)
			await materializeIntent(project, intent)
	}
}

type Intent = {
	id: string
	path: string
	content: string | Uint8Array
	ownerOnly: number
}

function latestIntent(db: DatabaseSync) {
	return db.prepare(`SELECT intent_id AS id, path, content, owner_only AS ownerOnly
		FROM file_write_intent
		WHERE path = ? ORDER BY rowid DESC LIMIT 1`)
}

function auditedTransaction<T>(db: DatabaseSync, run: () => T): T {
	db.exec('BEGIN IMMEDIATE')
	try {
		const result = run()
		db.exec('COMMIT')
		return result
	} catch (error) {
		// Roll back the partial transaction; the error itself propagates
		// unchanged to the caller below.
		db.exec('ROLLBACK')
		throw error
	}
}

async function intentContent(
	project: Project,
	{ path, content, ownerOnly }: Intent,
) {
	if (
		!ownerOnly ||
		typeof content !== 'string' ||
		!content.startsWith(redrawUpdatePrefix)
	)
		return content
	const update = JSON.parse(
		content.slice(redrawUpdatePrefix.length),
	) as RedrawUpdate
	let document: unknown
	try {
		document = JSON.parse((await project.readFile(path)).toString())
	} catch (error) {
		if (update.kind !== 'profile' || !isFsError(error, 'ENOENT')) throw error
		document = {}
	}
	if (update.kind === 'profile') {
		return JSON.stringify({
			...(document as Record<string, unknown>),
			[update.imagePath]: { profile: update.profile },
		})
	}
	const registry = document as AssetRegistry
	const entry = registry.entries.find(
		(entry) => entry.id === update.assetId && entry.path === update.imagePath,
	)
	if (entry) {
		entry.status = 'drawn'
		delete entry.mattingUnavailableIssue
	}
	return `${JSON.stringify(registry, null, '\t')}\n`
}

async function materializeIntent(project: Project, intent: Intent) {
	const { id, path } = intent
	const db = project.database
	await project.writeFile(
		path,
		await intentContent(project, intent),
		(install) =>
			auditedTransaction(db, () => {
				const current = db
					.prepare(
						'SELECT intent_id FROM file_write_intent WHERE path = ? ORDER BY rowid DESC LIMIT 1',
					)
					.get(path)
				if (current?.intent_id !== id) return false
				install()
				return true
			}),
	)
	db.prepare(`DELETE FROM file_write_intent WHERE path = ? AND rowid <=
		(SELECT rowid FROM file_write_intent WHERE intent_id = ?)`).run(path, id)
}

/**
 * Startup reconciliation for audited writes (audit R13): rows left in
 * `file_write_intent` are writes whose database half committed but whose
 * file half never completed — a crash or a failed write between the two.
 * The database is the source of truth and the row carries the full content,
 * so materializing the file is always safe, even when the file write did
 * land before the crash: the content is identical. Only the newest
 * intent per path may be installed; SQLite serializes the final check
 * and rename with new commits even across separate project connections.
 */
export async function reconcileAuditedWrites(
	project: Project,
	matches: (path: string) => boolean = () => true,
	ownerOnly = false,
) {
	const rows = project.database
		.prepare(
			`SELECT intent_id AS id, path, content, owner_only AS ownerOnly FROM file_write_intent
			 WHERE owner_only = ?
			   AND rowid IN (SELECT MAX(rowid) FROM file_write_intent GROUP BY path)
			 ORDER BY rowid`,
		)
		.all(Number(ownerOnly)) as Intent[]
	const selected = rows.filter(({ path }) => matches(path))
	for (const row of selected) await materializeIntent(project, row)
	return selected.length
}

export function recoverOwnerAuditedWrites(project: Project) {
	return withResourceLock(project, artRegistryResource, () =>
		reconcileAuditedWrites(project, undefined, true),
	)
}
