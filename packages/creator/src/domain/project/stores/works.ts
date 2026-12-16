import type { DatabaseSync } from 'node:sqlite'
import { DomainProjectError } from '../errors'
import type {
	ChapterRecord,
	ChapterStatus,
	WorkRecord,
	WorkStatus,
} from '../types'
import {
	CapabilityStore,
	createTransactionState,
	parseJsonObject,
	requireRecord,
	type TransactionState,
} from './common'

interface WorkRow {
	work_id: string
	volume_id: string
	title: string
	status: WorkStatus
	revision: number
	metadata_json: string
	created_at: number
	updated_at: number
}

interface ChapterRow {
	work_id: string
	chapter_id: string
	volume_id: string
	title: string
	seq: number
	status: ChapterStatus
	published: number
	revision: number
	created_at: number
	updated_at: number
}

function mapWork(row: WorkRow): WorkRecord {
	return {
		workId: row.work_id,
		volumeId: row.volume_id,
		title: row.title,
		status: row.status,
		revision: row.revision,
		metadata: parseJsonObject(row.metadata_json),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function mapChapter(row: ChapterRow): ChapterRecord {
	return {
		workId: row.work_id,
		chapterId: row.chapter_id,
		volumeId: row.volume_id,
		title: row.title,
		seq: row.seq,
		status: row.status,
		published: row.published === 1,
		revision: row.revision,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export interface UpsertWorkInput {
	workId: string
	volumeId: string
	title: string
	status?: WorkStatus
	revision?: number
	metadata?: Record<string, unknown>
	now?: number
}

export interface UpsertChapterInput {
	workId: string
	chapterId: string
	volumeId: string
	title: string
	seq: number
	status?: ChapterStatus
	published?: boolean
	revision?: number
	now?: number
}

export class WorkStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- Work ---

	upsertWork(input: UpsertWorkInput): WorkRecord {
		const now = input.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getWork(input.workId)
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO work (
							work_id, volume_id, title, status, revision, metadata_json, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.workId,
						input.volumeId,
						input.title,
						input.status ?? 'idle',
						input.revision ?? 1,
						JSON.stringify(input.metadata ?? {}),
						now,
						now,
					)
			} else {
				this.db
					.prepare(
						`UPDATE work
						SET volume_id = ?, title = ?, status = ?, revision = ?, metadata_json = ?, updated_at = ?
						WHERE work_id = ?`,
					)
					.run(
						input.volumeId,
						input.title,
						input.status ?? existing.status,
						input.revision ?? existing.revision,
						JSON.stringify(input.metadata ?? existing.metadata),
						now,
						input.workId,
					)
			}
			return requireRecord(this.getWork(input.workId), 'Work', input.workId)
		})
	}

	getWork(workId: string): WorkRecord | undefined {
		const row = this.db
			.prepare('SELECT * FROM work WHERE work_id = ?')
			.get(workId) as WorkRow | undefined
		return row ? mapWork(row) : undefined
	}

	listWorks(): WorkRecord[] {
		const rows = this.db
			.prepare('SELECT * FROM work ORDER BY created_at ASC, work_id ASC')
			.all() as unknown as WorkRow[]
		return rows.map(mapWork)
	}

	bumpWorkRevision(workId: string, now = Date.now()): number {
		const row = this.db
			.prepare(
				'UPDATE work SET revision = revision + 1, updated_at = ? WHERE work_id = ? RETURNING revision',
			)
			.get(now, workId) as { revision: number } | undefined
		if (!row) {
			throw new DomainProjectError(
				'not_found',
				`Work not found: ${workId}`,
				workId,
			)
		}
		return row.revision
	}

	updateWorkStatus(
		workId: string,
		status: WorkStatus,
		now = Date.now(),
	): WorkRecord {
		const result = this.db
			.prepare('UPDATE work SET status = ?, updated_at = ? WHERE work_id = ?')
			.run(status, now, workId)
		if (Number(result.changes) === 0) {
			throw new DomainProjectError(
				'not_found',
				`Work not found: ${workId}`,
				workId,
			)
		}
		return requireRecord(this.getWork(workId), 'Work', workId)
	}

	// --- Chapter ---

	upsertChapter(input: UpsertChapterInput): ChapterRecord {
		const now = input.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getChapter(input.workId, input.chapterId)
			if (!existing) {
				this.db
					.prepare(
						`INSERT INTO chapter (
							work_id, chapter_id, volume_id, title, seq, status, published, revision, created_at, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						input.workId,
						input.chapterId,
						input.volumeId,
						input.title,
						input.seq,
						input.status ?? 'pending',
						input.published ? 1 : 0,
						input.revision ?? 1,
						now,
						now,
					)
			} else {
				this.db
					.prepare(
						`UPDATE chapter
						SET volume_id = ?, title = ?, seq = ?, status = ?, published = CASE WHEN publication_id IS NOT NULL THEN 1 ELSE ? END, revision = ?, updated_at = ?
						WHERE work_id = ? AND chapter_id = ?`,
					)
					.run(
						input.volumeId,
						input.title,
						input.seq,
						input.status ?? existing.status,
						(input.published ?? existing.published) ? 1 : 0,
						input.revision ?? existing.revision,
						now,
						input.workId,
						input.chapterId,
					)
			}
			return requireRecord(
				this.getChapter(input.workId, input.chapterId),
				'Chapter',
				`${input.workId}/${input.chapterId}`,
			)
		})
	}

	getChapter(workId: string, chapterId: string): ChapterRecord | undefined {
		const row = this.db
			.prepare('SELECT * FROM chapter WHERE work_id = ? AND chapter_id = ?')
			.get(workId, chapterId) as ChapterRow | undefined
		return row ? mapChapter(row) : undefined
	}

	listChapters(
		workId: string,
		chapterIds?: readonly string[],
	): ChapterRecord[] {
		const filter = chapterIds
			? 'AND chapter_id IN (SELECT value FROM json_each(?))'
			: ''
		const args = chapterIds ? [workId, JSON.stringify(chapterIds)] : [workId]
		const rows = this.db
			.prepare(
				`SELECT * FROM chapter WHERE work_id = ? ${filter} ORDER BY seq ASC, chapter_id ASC`,
			)
			.all(...args) as unknown as ChapterRow[]
		return rows.map(mapChapter)
	}

	bumpChapterRevision(
		workId: string,
		chapterId: string,
		now = Date.now(),
	): number {
		const row = this.db
			.prepare(
				`UPDATE chapter SET revision = revision + 1, updated_at = ?
				WHERE work_id = ? AND chapter_id = ? RETURNING revision`,
			)
			.get(now, workId, chapterId) as { revision: number } | undefined
		if (!row) {
			throw new DomainProjectError(
				'not_found',
				`Chapter not found: ${workId}/${chapterId}`,
				chapterId,
			)
		}
		return row.revision
	}

	updateChapterStatus(
		workId: string,
		chapterId: string,
		status: ChapterStatus,
		options?: { published?: boolean; bumpRevision?: boolean; now?: number },
	): ChapterRecord {
		const now = options?.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getChapter(workId, chapterId)
			if (!existing) {
				throw new DomainProjectError(
					'not_found',
					`Chapter not found: ${workId}/${chapterId}`,
					chapterId,
				)
			}
			const published =
				existing.published &&
				this.db
					.prepare(
						'SELECT publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
					)
					.get(workId, chapterId)?.publication_id
					? true
					: (options?.published ?? existing.published)
			const revision = options?.bumpRevision
				? existing.revision + 1
				: existing.revision
			this.db
				.prepare(
					`UPDATE chapter
					SET status = ?, published = ?, revision = ?, updated_at = ?
					WHERE work_id = ? AND chapter_id = ?`,
				)
				.run(status, published ? 1 : 0, revision, now, workId, chapterId)
			return requireRecord(
				this.getChapter(workId, chapterId),
				'Chapter',
				`${workId}/${chapterId}`,
			)
		})
	}
}
