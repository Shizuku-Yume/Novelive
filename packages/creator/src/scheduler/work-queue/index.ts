import type { DatabaseSync } from 'node:sqlite'
import type { ProductionQueue } from '../../contract/queue'

export type QueueEntry =
	| NonNullable<ProductionQueue['active']>
	| ProductionQueue['queued'][number]
	| ProductionQueue['inactive'][number]
export type QueueWork = Pick<
	Exclude<QueueEntry, { status: 'unavailable' }>,
	'link' | 'title' | 'projectDir'
>
export type QueueMove = -1 | 1

type Participant = {
	read(): QueueEntry | null
	busy(): boolean
	wake(): void
	/**
	 * Persisted queue position of the work (`work.queue_pos`), when the
	 * participant can reach its project database; orders works nobody moved
	 * this process the way the creator arranged them before a restart.
	 */
	position?(): number | undefined
	/** Persist the position after a creator move (QUE-2). */
	move?(position: number): void
}

/**
 * Live preparation detail the session feeds the queue entry with; the
 * counters come from the in-memory progress reporter, the status from the
 * persisted state machine — the queue never re-derives either.
 */
export type QueuePreparation = {
	status: 'running' | 'stopped' | 'failed' | 'blocked' | 'done'
	/** The running stage as structured counters; the UI formats it in the
	 * active locale — never a pre-built server string. */
	activeStage?: {
		id: 'preview' | 'synthesis' | 'screening' | 'candidates'
		done: number
		total: number
	}
	done: number
	total: number
}

/**
 * Persisted preparation truth for the queue: the live session feeds counters
 * through `preparation`, but at startup recovery no session exists — the
 * state machine row in project.db is the only thing a restart can honestly
 * show, so the queue reads it as the fallback. Works with no preparation
 * row at all never started and stay invisible.
 */
function persistedPreparation(
	db: DatabaseSync,
	workId: string,
): QueuePreparation | undefined {
	const row = db
		.prepare(`SELECT status FROM preparation_state WHERE work_id = ?`)
		.get(workId) as { status: string } | undefined
	if (!row) return undefined
	if (
		row.status !== 'running' &&
		row.status !== 'stopped' &&
		row.status !== 'failed' &&
		row.status !== 'blocked' &&
		row.status !== 'done'
	)
		return undefined
	// A restart never resumes preparation by itself (D1/D2): what was
	// running when the app died is reported as stopped/crashed by the
	// recovery migration, but anything still marked running here is not
	// burning anything yet — report it stopped rather than lie.
	return {
		status: row.status === 'running' ? 'stopped' : row.status,
		done: 0,
		total: 0,
	}
}

export function readQueueWork(
	db: DatabaseSync,
	work: QueueWork,
	preparation?: QueuePreparation,
) {
	const state = db
		.prepare(
			`SELECT status, pause_reason AS reason,
				EXISTS (SELECT 1 FROM chapter WHERE work_id = w.work_id) AS has_chapters
			FROM work w WHERE work_id = ?
			AND ((status = 'paused' AND pause_reason = 'crashed')
				OR EXISTS (SELECT 1 FROM chapter WHERE work_id = w.work_id)
				OR EXISTS (SELECT 1 FROM preparation_state WHERE work_id = w.work_id)
				OR ? = 1)`,
		)
		.get(work.link.workId, preparation ? 1 : 0) as
		| (Pick<Extract<QueueEntry, { reason: string }>, 'status' | 'reason'> & {
				has_chapters: number
		  })
		| (Pick<Exclude<QueueEntry, { reason: string }>, 'status'> & {
				reason: null
				has_chapters: number
		  })
		| undefined
	if (!state) return null
	const { status, reason } = state
	// A work whose chapter rows do not exist yet is in preparation: previews,
	// synthesis, screening and visual candidates burn model calls before the
	// production slot exists, and the queue must show exactly that. The one
	// exception is the crash pause: a crashed work must stay visible with
	// its honest reason even when it never got far enough to write a
	// preparation row — vanishing would hide exactly the work the creator
	// has to continue.
	if (!state.has_chapters) {
		const detail = preparation ?? persistedPreparation(db, work.link.workId)
		// A crash pause is the honest work truth until chapter rows exist:
		// preparation detail only overlays it while preparation is genuinely
		// in flight. A failed/stopped/blocked preparation behind a crashed
		// work is transient detail — the creator must still continue the
		// crash, so the row keeps the crash reason instead of flipping to
		// 准备失败/准备被挡住 and hiding what there is to act on.
		if (status === 'paused' && reason === 'crashed') {
			if (detail?.status === 'running')
				return {
					...work,
					status: 'preparing',
					preparation: {
						status: detail.status,
						...(detail.activeStage ? { activeStage: detail.activeStage } : {}),
						done: detail.done,
						total: detail.total,
					},
				} as QueueEntry
			return { ...work, status, reason } as QueueEntry
		}
		if (!detail) return null
		return {
			...work,
			status: 'preparing',
			preparation: {
				status: detail.status,
				...(detail.activeStage ? { activeStage: detail.activeStage } : {}),
				done: detail.done,
				total: detail.total,
			},
		} as QueueEntry
	}
	return {
		...work,
		status,
		...(reason === null ? {} : { reason }),
	} as QueueEntry
}

export class WorkQueue {
	private readonly restored = new Map<string, QueueEntry>()
	private readonly participants = new Map<string, Participant>()
	private order: string[] = []
	private owner: string | undefined
	private pending = false
	private closed = false

	constructor(private readonly onChange: (queue: ProductionQueue) => void) {}

	restore(entry: QueueEntry) {
		this.restored.set(
			entry.status === 'unavailable'
				? `unavailable:${entry.bindingKey}`
				: entry.link.workId,
			entry,
		)
	}

	attach(workId: string, participant: Participant) {
		this.participants.set(workId, participant)
	}

	detach(workId: string) {
		this.participants.delete(workId)
		this.changed()
	}

	enqueueFirst(workId: string) {
		this.order = [workId, ...this.order.filter((id) => id !== workId)]
	}

	granted(workId: string) {
		if (this.closed || this.owner !== workId) return false
		const item = this.participants.get(workId)
		const entry = item?.read()
		return (
			entry?.status === 'active' ||
			(entry?.status === 'queued' &&
				!item?.busy() &&
				this.syncOrder()[0]?.link.workId === workId)
		)
	}

	get busy() {
		return this.owner !== undefined
	}

	changed() {
		if (this.pending || this.closed) return
		this.pending = true
		queueMicrotask(() => {
			if (this.closed) return
			try {
				this.dispatch()
			} finally {
				this.pending = false
			}
			this.onChange(this.snapshot())
		})
	}

	move(workId: string, direction: QueueMove) {
		this.syncOrder()
		const from = this.order.indexOf(workId)
		const to = from + direction
		if (from < 0 || to < 0 || to >= this.order.length) return this.snapshot()
		const [item] = this.order.splice(from, 1)
		this.order.splice(to, 0, item)
		// Positions persist into each work's own project database through the
		// participant (QUE-2); cross-project ties interleave by attach order,
		// within one project — the case that matters, a series' volumes — the
		// arrangement survives restarts exactly.
		this.order.forEach((id, position) => {
			this.participants.get(id)?.move?.(position)
		})
		this.changed()
		return this.snapshot()
	}

	snapshot(): ProductionQueue {
		const queued = this.syncOrder()
		const snapshot: ProductionQueue = { active: null, queued, inactive: [] }
		for (const entry of this.restored.values()) {
			if (
				entry.status === 'unavailable' ||
				!this.participants.has(entry.link.workId)
			)
				add(entry)
		}
		for (const item of this.participants.values()) add(item.read())
		return snapshot

		function add(entry: QueueEntry | null) {
			if (!entry || entry.status === 'queued') return
			if (entry.status === 'active') snapshot.active = entry
			else snapshot.inactive.push(entry)
		}
	}

	close() {
		this.closed = true
	}

	private syncOrder() {
		const queued = new Map<string, ProductionQueue['queued'][number]>()
		for (const [id, item] of this.participants) {
			const entry = item.read()
			if (entry?.status === 'queued') queued.set(id, entry)
		}
		const ordered: ProductionQueue['queued'] = []
		for (const id of this.order) {
			const entry = queued.get(id)
			if (!entry) continue
			ordered.push(entry)
			queued.delete(id)
		}
		// Works nobody moved this process keep their persisted arrangement:
		// without this, a restart silently reverts the creator's ordering.
		const position = (id: string) => this.participants.get(id)?.position?.()
		const leftover = [...queued.values()].sort((a, b) => {
			const pa = position(a.link.workId)
			const pb = position(b.link.workId)
			if (pa === undefined && pb === undefined) return 0
			if (pa === undefined) return 1
			if (pb === undefined) return -1
			return pa - pb
		})
		ordered.push(...leftover)
		this.order = ordered.map(({ link }) => link.workId)
		return ordered
	}

	private dispatch() {
		const current = this.owner && this.participants.get(this.owner)
		// A stop or failure can release the DB status while requests are still unwinding.
		if (current && (current.read()?.status === 'active' || current.busy()))
			return
		this.syncOrder()
		this.owner = this.order[0]
		if (this.owner) this.participants.get(this.owner)?.wake()
	}
}
