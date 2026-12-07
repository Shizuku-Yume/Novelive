import type { DatabaseSync } from 'node:sqlite'
import type { ProductionQueue } from '../../contract/queue'
import { firstChapterReadyAt } from '../../project/visual-workbench'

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

/**
 * 「等待视觉定稿」投影（task06 契约修订 fx-ui §2）：confirm_visual 相位
 * 已死——章节行在放行门成立那一刻提交并当场恢复，等待定稿的作品永不
 * 坐在 awaiting_confirm 里，书库/队列的诚实信号只能从持久行重推导。
 * 视觉活动存在且第一章放行门未开时投影为真；闸门经 firstChapterReadyAt
 * 判定——与派发循环/afterCardFinalized 完全同一份逻辑（继承画风的续卷
 * 无画风卡行但系列级 confirmed 条目的闸门照样开）。
 *
 * 「视觉活动」与 session.ts workbenchVisual 的同一边界
 * （state.ts preparationReachedVisualStages）：卡行/候选行直接算；准备
 * 状态行只在视觉弧（筛选/候选）真正开始过之后才算——停在/失败在预读/
 * 综合（纯文本阶段）的准备一行视觉单元都没跑，工作台还是空的，不能亮
 * 「等你定稿」。行内逻辑与 preparationReachedVisualStages 逐条对应；
 * 这里吃 db 句柄而不是 Project（队列投影的调用面只有数据库），stages
 * JSON 的解析因此就地重述同一判定，两处不得分歧。
 */
function visualPending(
	db: DatabaseSync,
	projectRoot: string,
	workId: string,
): boolean {
	const row = db
		.prepare(
			`SELECT
				EXISTS (SELECT 1 FROM visual_card WHERE work_id = ?) AS has_cards,
				EXISTS (SELECT 1 FROM visual_candidate WHERE work_id = ?) AS has_candidates,
				(SELECT status FROM preparation_state WHERE work_id = ?) AS preparation,
				(SELECT stages FROM preparation_state WHERE work_id = ?) AS stages`,
		)
		.get(workId, workId, workId, workId) as
		| {
				has_cards: number
				has_candidates: number
				preparation: string | null
				stages: string | null
		  }
		| undefined
	let preparationActivity = false
	if (row?.preparation === 'done') {
		preparationActivity = true
	} else if (
		row?.preparation !== null &&
		row?.preparation !== undefined &&
		row.preparation !== 'idle' &&
		row.preparation !== 'blocked' &&
		row.preparation !== 'running'
	) {
		// stopped/failed：视觉弧（screening/candidates）离开过 pending 才算
		// 视觉活动；stages 列缺失/为空的老库退化为旧边界，宁可多亮不漏亮。
		if (!row.stages) {
			preparationActivity = true
		} else {
			try {
				const stages = JSON.parse(row.stages) as {
					id?: string
					status?: string
				}[]
				if (!stages.length) {
					preparationActivity = true
				} else {
					preparationActivity = stages.some(
						(stage) =>
							(stage.id === 'screening' || stage.id === 'candidates') &&
							stage.status !== 'pending',
					)
				}
			} catch {
				preparationActivity = true
			}
		}
	}
	const activity =
		row !== undefined &&
		(row.has_cards === 1 || row.has_candidates === 1 || preparationActivity)
	if (!activity) return false
	return !firstChapterReadyAt(db, projectRoot, workId)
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
	if (!state.has_chapters) {
		const detail = preparation ?? persistedPreparation(db, work.link.workId)
		// 「等待视觉定稿」投影只在条目的 status 确实是 preparing/paused
		// 时附着（opt 字段：为假即缺省）——等待定稿的视觉活动本身就让
		// 作品可见，投影先于可见性剪枝计算，不然后半句永远轮不到。
		const pending = visualPending(db, work.projectDir, work.link.workId)
		// wire 形状是 closed object（additionalProperties: false）——
		// visualPending 必须排在展开之后，缺席时什么键都不留。
		const marker = pending ? { visualPending: true as const } : {}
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
					...marker,
				} as QueueEntry
			return { ...work, status, reason, ...marker } as QueueEntry
		}
		// 「准备 done 即停放」的可见性理由只有一个：闸门未开（视觉卡还
		// 没定稿），作品烧不了钱也进不了槽，藏在队列外创作者就永远
		// 发现不了它卡在定稿前。闸门一旦打开（继承画风/全部定稿），
		// 章节行随即提交、作品立刻进槽——停放理由消失，此时再按 done
		// detail 挂一行「等待」是噪声：它没有任何可待办的事。闸门已开
		// 而章节行尚未提交的过渡态按缺席处理，与 visualPending 投影
		// 同一闸门边界（firstChapterReadyAt）。
		const parkedDone =
			detail?.status === 'done' &&
			firstChapterReadyAt(db, work.projectDir, work.link.workId)
		if (!detail && !pending) return null
		if (parkedDone) return null
		return {
			...work,
			status: 'preparing',
			preparation: detail ?? { status: 'stopped', done: 0, total: 0 },
			...marker,
		} as QueueEntry
	}
	// confirm_visual 已死（fx-ui §2）：现行代码里 start 提交章节行后同一进程
	// 立刻 confirmVisual 恢复，行内永不停留。旧工程库里若有重启前残留的
	// confirm_visual 行（启动恢复只把 active/queued 翻成 crashed，不动
	// awaiting_confirm），不能原样透出——wire schema 已不承认这个 reason。
	// 此类作品的章节行从未被确认消费过，诚实映射是 confirm_first：等待
	// 创作者确认后开工，与 confirmFirst 确认点同一语义。DB 行是持久真相，
	// 其取值域比 wire 类型宽（旧值仍在库），故按 string 比较再收窄。
	const persisted: string | null = reason
	const wireReason =
		persisted === null
			? null
			: persisted === 'confirm_visual'
				? ('confirm_first' as const)
				: reason
	// 章节行只在放行门成立后提交——开工后的作品按定义不是「等待定稿」，
	// 下面的投影几乎必然为假；但 paused 行照样走同一份推导而不是按分支
	// 特判，恢复/重开边角（闸门因重开画风而重新关闭）下信号依然诚实。
	const marker =
		status === 'paused' && visualPending(db, work.projectDir, work.link.workId)
			? { visualPending: true as const }
			: {}
	return {
		...work,
		status,
		...(wireReason === null ? {} : { reason: wireReason }),
		...marker,
	} as QueueEntry
}

export class WorkQueue {
	private readonly restored = new Map<string, QueueEntry>()
	private readonly participants = new Map<string, Participant>()
	private order: string[] = []
	private owner: string | undefined
	private grantSignalled: string | undefined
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

	/**
	 * Drops every trace of a work: the live participant and the entry restored
	 * at startup (keyed by work id, or `unavailable:<bindingKey>` — the binding
	 * file name is the work id). Used when the work leaves the library or its
	 * binding moves; without this the restored row outlives the binding and the
	 * queue keeps asking the creator to confirm a work that no longer exists.
	 */
	evict(workId: string) {
		this.participants.delete(workId)
		this.restored.delete(workId)
		this.restored.delete(`unavailable:${workId}`)
		this.order = this.order.filter((id) => id !== workId)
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
				// The slot grant is not one-way static: dispatch() hands the slot
				// to the head-of-queue participant, but the grant itself only
				// materializes once the work row is actually queued (or active)
				// in its project database. A participant whose pump ran while the
				// row was still paused (the continue path requeues the row inside
				// the same transaction that ends in exactly one early-returned
				// pump) would otherwise wait forever: the pump's early return
				// emits no change, and dispatch() rightly refuses to wake the
				// owner again while it owns the slot. The queue owns the grant
				// condition, so it re-wakes the owner exactly once per flip —
				// tracked because an ungranted owner's early-returned pump
				// re-emits through onChange, and waking on every emission would
				// spin a microtask loop for as long as the work stays ungranted.
				// The participant's pump is idempotent, so the flip wake is the
				// only one the grant transition ever needs.
				const owner = this.owner
				const grantedNow = owner !== undefined && this.granted(owner)
				if (grantedNow && owner !== this.grantSignalled) {
					this.grantSignalled = owner
					this.participants.get(owner)?.wake()
				}
				if (!grantedNow) this.grantSignalled = undefined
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
