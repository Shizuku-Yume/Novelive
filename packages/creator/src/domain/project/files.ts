import { createHash, randomUUID } from 'node:crypto'
import { renameSync, rmSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AssetRegistry } from '@novelive/format/model'
import { isFileDeliveryError, whenFree } from '../../fs-error'
import { invalidateChapterScenes } from './chapter-scenes'
import { assertProjectPathContained } from './containment'
import { DomainProjectError, isFsError } from './errors'
import { indexBibleDocument } from './stores/bible-index'

export type AuditedFileProject = {
	readonly root: string
	readonly database: DatabaseSync
	readFile(relative: string): Promise<Buffer>
}

export type FileWriteIntent = {
	id: string
	path: string
	/** NULL 是删除意图，和写入一样须等业务提交后再交付。 */
	content: string | Uint8Array | null
	ownerOnly: number
}

export type RedrawUpdate =
	| { kind: 'registry'; assetId: string; imagePath: string }
	| { kind: 'profile'; imagePath: string; profile: unknown }

const redrawUpdatePrefix = 'redraw-update\n'

export function contentRevision(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function auditedTransaction<T>(db: DatabaseSync, run: () => T): T {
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

export async function writeProjectFileAtomic(
	root: string,
	relative: string,
	value: string | Uint8Array,
	options?: {
		signal?: AbortSignal
		install?: (rename: () => void) => boolean
	},
): Promise<void> {
	options?.signal?.throwIfAborted()
	const abs = await assertProjectPathContained(root, relative, 'write')
	const parent = dirname(abs)
	await mkdir(parent, { recursive: true })
	options?.signal?.throwIfAborted()
	const temporary = join(parent, `.${randomUUID()}.tmp`)
	try {
		await writeFile(temporary, value, {
			flag: 'wx',
			// 数据库已落盘而文件还在缓存里时断电，会留下空文件。
			flush: true,
			signal: options?.signal,
		})
		options?.signal?.throwIfAborted()
		const install = options?.install
		if (!install) {
			await whenFree(() => rename(temporary, abs))
		} else if (
			!(await whenFree(() => install(() => renameSync(temporary, abs))))
		) {
			await rm(temporary, { force: true })
		}
		invalidateChapterScenes(root, relative)
	} catch (error) {
		await rm(temporary, { force: true })
		throw error
	}
}

function latestIntent(db: DatabaseSync) {
	return db.prepare(`SELECT intent_id AS id, path, content, owner_only AS ownerOnly
		FROM file_write_intent
		WHERE path = ? ORDER BY rowid DESC LIMIT 1`)
}

async function intentContent(
	project: AuditedFileProject,
	{ path, content, ownerOnly }: FileWriteIntent,
): Promise<FileWriteIntent['content']> {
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
		(item) => item.id === update.assetId && item.path === update.imagePath,
	)
	if (entry) {
		entry.status = 'drawn'
		delete entry.mattingUnavailableIssue
	}
	return `${JSON.stringify(registry, null, '\t')}\n`
}

async function materializeIntent(
	project: AuditedFileProject,
	intent: FileWriteIntent,
): Promise<void> {
	const { id, path } = intent
	const db = project.database
	const install = (action: () => void) =>
		auditedTransaction(db, () => {
			const current = db
				.prepare(
					'SELECT intent_id FROM file_write_intent WHERE path = ? ORDER BY rowid DESC LIMIT 1',
				)
				.get(path)
			if (current?.intent_id !== id) return false
			action()
			return true
		})
	const content = await intentContent(project, intent)
	if (content === null) {
		const target = await assertProjectPathContained(project.root, path, 'write')
		await whenFree(() => install(() => rmSync(target, { force: true })))
		invalidateChapterScenes(project.root, path)
	} else {
		await writeProjectFileAtomic(project.root, path, content, { install })
	}
	clearIntent(db, id, path)
}

function clearIntent(db: DatabaseSync, id: string, path: string): void {
	db.prepare(
		`DELETE FROM file_write_intent WHERE path = ? AND rowid <=
		(SELECT rowid FROM file_write_intent WHERE intent_id = ?)`,
	).run(path, id)
}

export async function reconcilePendingIntents(
	project: AuditedFileProject,
	matches: (path: string) => boolean = () => true,
	ownerOnly = false,
): Promise<number> {
	const rows = project.database
		.prepare(
			`SELECT intent_id AS id, path, content, owner_only AS ownerOnly FROM file_write_intent
			 WHERE owner_only = ?
			   AND rowid IN (SELECT MAX(rowid) FROM file_write_intent GROUP BY path)
			 ORDER BY rowid`,
		)
		.all(Number(ownerOnly)) as FileWriteIntent[]
	const selected = rows.filter(({ path }) => matches(path))
	for (const row of selected) {
		// 原子改名之后、清除意图之前断电，文件已经交付，不能再覆盖一次。
		if (row.content === null) {
			await materializeIntent(project, row)
			continue
		}
		const content = await intentContent(project, row)
		let installed: Buffer | undefined
		try {
			installed = await project.readFile(row.path)
		} catch (error) {
			if (!isFsError(error, 'ENOENT')) throw error
		}
		if (
			content !== null &&
			installed?.equals(
				typeof content === 'string' ? Buffer.from(content) : content,
			)
		)
			clearIntent(project.database, row.id, row.path)
		else await materializeIntent(project, row)
	}
	return selected.length
}

/**
 * Atomic file+database write with the database as the source of truth.
 *
 * Phase 1 commits the write intent — path and full new content — together
 * with the bookkeeping `record()` performs, in a single SQLite transaction.
 * Phase 2 materializes the file; phase 3 clears the intent. A crash or a
 * failed file write after the commit leaves the intent row behind, and
 * `recoverProject` / `reconcileAuditedWrites` at project open materializes
 * the file from it. Because the content rides in the committed database row,
 * the file can never end up ahead of the database and no rollback is ever
 * needed.
 */
export async function writeAuditedFile<T = string>(
	project: AuditedFileProject,
	path: string,
	after: string | Uint8Array,
	record: () => T,
): Promise<T> {
	return writeAuditedFiles(project, [[path, after]], record)
}

export async function writeAuditedFiles<T>(
	project: AuditedFileProject,
	files: Iterable<readonly [string, string | Uint8Array | null]>,
	record: (intents: readonly FileWriteIntent[]) => T,
	ownerOnly = false,
	precondition?: () => void,
	onPendingMaterialization?: (path: string) => void,
): Promise<T> {
	if (ownerOnly) await reconcilePendingIntents(project, undefined, true)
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
				const row = current.get(path) as FileWriteIntent | undefined
				return row ? [row] : []
			})
			if (pending.length) return { status: 'pending' as const, pending }
			// 重放旧意图后，在同一写事务内核对范围，不能先让新内容进入设定索引。
			precondition?.()
			for (const { id, path, content } of intents) {
				insert.run(id, path, content, Date.now(), Number(ownerOnly))
				indexBibleDocument(db, path, content)
			}
			return { status: 'committed' as const, result: record(intents) }
		})
		if (attempt.status === 'committed') {
			for (const intent of intents) {
				try {
					await materializeIntent(project, intent)
				} catch (error) {
					if (
						!onPendingMaterialization ||
						(!isFileDeliveryError(error) &&
							!(
								error instanceof DomainProjectError &&
								error.code === 'path_escape'
							))
					)
						throw error
					onPendingMaterialization(intent.path)
				}
			}
			return attempt.result
		}
		for (const intent of attempt.pending)
			await materializeIntent(project, intent)
	}
}
