import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { CommandInput } from '../../../contract/commands'
import type {
	CardChange,
	DecisionRef,
	ObjectRef,
	UiCardDto,
} from '../../../contract/refs'
import { DomainProjectError } from '../errors'
import type {
	AnchorKind,
	CrewRole,
	EntryKind,
	MessageFocus,
	SessionEntryRecord,
	SessionOrigin,
	SessionRecord,
	SessionStatus,
} from '../types'
import { CREW_ROLES } from '../types'
import {
	CapabilityStore,
	createTransactionState,
	parseJsonObject,
	parseJsonValue,
	requireRecord,
	type TransactionState,
} from './common'

interface SessionRow {
	scope_refs: string
	last_entry_id: string | null
	last_preview: string | null
	session_id: string
	work_id: string
	role: CrewRole
	anchor_kind: AnchorKind
	anchor_id: string
	linked_session_id: string | null
	title: string
	status: SessionStatus
	origin: SessionOrigin
	progress_json: string | null
	input_hash: string | null
	steered: number
	created_at: number
	updated_at: number
}

interface SessionEntryRow {
	origin: SessionOrigin
	executor_role: CrewRole
	reply_to_entry_id: string | null
	decision_ref: string | null
	task_id: string | null
	execution_id: string | null
	effective_at: SessionEntryRecord['effectiveAt'] | null
	entry_id: string
	session_id: string
	seq: number
	kind: EntryKind
	actor: string
	focus_json: string | null
	content_json: string
	created_at: number
}

function mapSession(row: SessionRow): SessionRecord {
	return {
		sessionId: row.session_id,
		scopeRefs: JSON.parse(row.scope_refs) as ObjectRef[],
		lastEntryId: row.last_entry_id ?? undefined,
		lastPreview: row.last_preview ?? undefined,
		workId: row.work_id,
		role: row.role,
		anchorKind: row.anchor_kind,
		anchorId: row.anchor_id,
		linkedSessionId: row.linked_session_id,
		title: row.title,
		status: row.status,
		origin: row.origin,
		progress: parseJsonValue<Record<string, unknown>>(row.progress_json),
		inputHash: row.input_hash,
		steered: row.steered === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function mapSessionEntry(row: SessionEntryRow): SessionEntryRecord {
	return {
		entryId: row.entry_id,
		origin: row.origin,
		executorRole: row.executor_role,
		replyToEntryId: row.reply_to_entry_id ?? undefined,
		decisionRef: parseJsonValue<DecisionRef>(row.decision_ref) ?? undefined,
		taskId: row.task_id ?? undefined,
		executionId: row.execution_id ?? undefined,
		effectiveAt: row.effective_at ?? undefined,
		sessionId: row.session_id,
		seq: row.seq,
		kind: row.kind,
		actor: row.actor,
		focus: parseJsonValue<MessageFocus>(row.focus_json),
		content: parseJsonObject(row.content_json),
		createdAt: row.created_at,
	}
}

export interface CreateSessionInput {
	scopeRefs?: ObjectRef[]
	sessionId?: string
	workId: string
	role: CrewRole
	anchorKind: AnchorKind
	anchorId: string
	linkedSessionId?: string | null
	title: string
	status?: SessionStatus
	origin: SessionOrigin
	progress?: Record<string, unknown> | null
	inputHash?: string | null
	steered?: boolean
	now?: number
}

export interface AppendSessionEntryInput {
	sourceSessionId?: string
	origin?: SessionOrigin
	executorRole?: CrewRole
	replyToEntryId?: string
	decisionRef?: DecisionRef
	taskId?: string
	executionId?: string
	effectiveAt?: SessionEntryRecord['effectiveAt']
	entryId?: string
	sessionId: string
	kind: EntryKind
	actor: string
	focus?: MessageFocus | null
	content: Record<string, unknown>
	now?: number
}

export interface EmitSyncEntryInput {
	sourceSessionId?: string
	workId: string
	sessionId?: string
	targetRole?: CrewRole
	anchorKind?: AnchorKind
	anchorId?: string
	actor: string
	summary: Record<string, unknown>
	focus?: MessageFocus
	alsoNotifyProducer?: boolean
	now?: number
}

export class SessionStore extends CapabilityStore {
	constructor(
		db: DatabaseSync,
		txState: TransactionState = createTransactionState(),
	) {
		super(db, txState)
	}

	// --- Session & Entries ---

	createSession(input: CreateSessionInput): SessionRecord {
		const sessionId = input.sessionId ?? randomUUID()
		const now = input.now ?? Date.now()
		this.db
			.prepare(
				`INSERT INTO session (
					session_id, work_id, role, anchor_kind, anchor_id, linked_session_id,
					title, status, origin, progress_json, input_hash, steered, created_at, updated_at, scope_refs
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				sessionId,
				input.workId,
				input.role,
				input.anchorKind,
				input.anchorId,
				input.linkedSessionId ?? null,
				input.title,
				input.status ?? 'idle',
				input.origin,
				input.progress ? JSON.stringify(input.progress) : null,
				input.inputHash ?? null,
				input.steered ? 1 : 0,
				now,
				now,
				JSON.stringify(input.scopeRefs ?? []),
			)
		return requireRecord(this.getSession(sessionId), 'Session', sessionId)
	}

	getSession(sessionId: string): SessionRecord | undefined {
		const row = this.db
			.prepare('SELECT * FROM session WHERE session_id = ?')
			.get(sessionId) as SessionRow | undefined
		return row ? mapSession(row) : undefined
	}

	findSessionByAnchor(
		workId: string,
		role: CrewRole,
		anchorKind: AnchorKind,
		anchorId: string,
	): SessionRecord | undefined {
		const row = this.db
			.prepare(
				`SELECT * FROM session
				WHERE work_id = ? AND role = ? AND anchor_kind = ? AND anchor_id = ?
				AND session_id NOT GLOB 'child:*' AND session_id NOT GLOB 'manual:*'
				ORDER BY updated_at DESC, created_at DESC, rowid DESC
				LIMIT 1`,
			)
			.get(workId, role, anchorKind, anchorId) as SessionRow | undefined
		return row ? mapSession(row) : undefined
	}

	page(input: CommandInput<'session.list'>) {
		const {
			workId,
			query,
			volumeId,
			anchorId,
			anchorKind,
			status,
			statuses,
			role,
			cursor,
			limit = 40,
		} = input
		const where = ['work_id=?']
		const params: SQLInputValue[] = [workId]
		if (input.linkedSessionId) {
			where.push("session_id GLOB 'child:*' AND linked_session_id=?")
			params.push(input.linkedSessionId)
		} else where.push("session_id NOT GLOB 'child:*'")
		if (volumeId) {
			where.push('work_id IN (SELECT work_id FROM work WHERE volume_id=?)')
			params.push(volumeId)
		}
		if (role) {
			where.push('role=?')
			params.push(role)
		}
		if (status) {
			where.push('status=?')
			params.push(status)
		}
		if (statuses?.length) {
			where.push('status IN (' + statuses.map(() => '?').join(',') + ')')
			params.push(...statuses)
		}
		if (anchorId) {
			where.push('anchor_id=?')
			params.push(anchorId)
		}
		if (anchorKind) {
			where.push('anchor_kind=?')
			params.push(anchorKind)
		}
		if (query?.trim()) {
			where.push(
				"instr(lower(title||' '||coalesce(last_preview,'')),lower(?))>0",
			)
			params.push(query.trim())
		}
		const groupCounts = this.db
			.prepare(
				`SELECT role,count(*) AS count FROM session WHERE ${where.join(' AND ')} GROUP BY role ORDER BY role`,
			)
			.all(...params) as { role: CrewRole; count: number }[]
		if (cursor) {
			const anchor = this.db
				.prepare(
					'SELECT updated_at FROM session WHERE work_id=? AND session_id=?',
				)
				.get(workId, cursor)
			if (!anchor)
				throw new DomainProjectError('invalid_document', '会话游标与作品不符。')
			where.push('(updated_at<? OR (updated_at=? AND session_id>?))')
			params.push(anchor.updated_at, anchor.updated_at, cursor)
		}
		const rows = this.db
			.prepare(
				`SELECT * FROM session WHERE ${where.join(' AND ')} ORDER BY updated_at DESC,session_id LIMIT ?`,
			)
			.all(...params, limit + 1) as unknown as SessionRow[]
		const more = rows.length > limit
		if (more) rows.pop()
		return {
			sessions: rows.map(mapSession),
			groupCounts,
			nextCursor: more ? rows[limit - 1].session_id : null,
		}
	}
	timeline(input: CommandInput<'session.get'>) {
		const {
			workId,
			sessionId,
			aroundEntryId,
			cardId,
			proposalId,
			limit = 60,
		} = input
		let before = input.beforeSeq
		const search = aroundEntryId
			? {
					sql: 'SELECT seq FROM session_entry WHERE session_id=? AND entry_id=?',
					args: [sessionId, aroundEntryId],
				}
			: cardId
				? {
						sql: "SELECT seq FROM session_entry WHERE session_id=? AND kind='card' AND json_extract(content_json,'$.card.cardId')=?",
						args: [sessionId, cardId],
					}
				: proposalId
					? {
							sql: 'SELECT e.seq FROM proposal p JOIN session_entry e ON e.entry_id=p.entry_id WHERE p.work_id=? AND p.session_id=? AND e.session_id=? AND p.proposal_id=?',
							args: [workId, sessionId, sessionId, proposalId],
						}
					: undefined
		if (search) {
			const anchor = this.db.prepare(search.sql).get(...search.args)
			if (!anchor)
				throw new DomainProjectError('not_found', '本会话中没有这条记录。')
			before = Math.max(limit + 1, Number(anchor.seq) + Math.ceil(limit / 2))
		}
		const args: SQLInputValue[] = [sessionId]
		if (before !== undefined) args.push(before)
		const rows = this.db
			.prepare(
				`SELECT * FROM session_entry WHERE session_id=? ${before !== undefined ? 'AND seq<?' : ''} ORDER BY seq DESC LIMIT ?`,
			)
			.all(...args, limit + 1) as unknown as SessionEntryRow[]
		const more = rows.length > limit
		if (more) rows.pop()
		const entries = rows.reverse().map(mapSessionEntry)
		const first = entries[0]?.seq ?? 0
		const proposals = this.db
			.prepare(`SELECT p.proposal_id FROM session_entry e JOIN proposal p ON p.session_id=e.session_id AND p.entry_id=e.entry_id WHERE e.session_id=? AND e.seq BETWEEN ? AND ? AND p.work_id=?
 UNION ALL SELECT proposal_id FROM proposal WHERE work_id=? AND session_id=? AND entry_id IS NULL AND ? IS NULL LIMIT ?`)
			.all(
				sessionId,
				first,
				entries.at(-1)?.seq ?? 0,
				workId,
				workId,
				sessionId,
				before ?? null,
				limit,
			)
		return {
			entries,
			nextBeforeSeq: more ? first : null,
			proposalIds: proposals.map((p) => String(p.proposal_id)),
		}
	}

	nameFromFirstMessage(sessionId: string, title: string) {
		this.db
			.prepare(
				'UPDATE session SET title=? WHERE session_id=? AND last_entry_id IS NULL',
			)
			.run(title, sessionId)
	}

	preview(sessionId: string) {
		const row = this.db
			.prepare(`SELECT * FROM session_entry WHERE session_id=? AND kind!='tool'
 AND coalesce(json_extract(content_json,'$.displaySummary'),json_extract(content_json,'$.card.summary'),json_extract(content_json,'$.summary'),json_extract(content_json,'$.message.content')) IS NOT NULL ORDER BY seq DESC LIMIT 1`)
			.get(sessionId) as SessionEntryRow | undefined
		return row ? mapSessionEntry(row) : undefined
	}

	listSessions(
		workId: string,
		filter?: {
			includeChildren?: boolean
			role?: CrewRole
			status?: SessionStatus
			anchorKind?: AnchorKind
			anchorId?: string
		},
	): SessionRecord[] {
		const clauses = ['work_id = ?']
		const params: SQLInputValue[] = [workId]
		if (!filter?.includeChildren) clauses.push("session_id NOT GLOB 'child:*'")
		if (filter?.role) {
			clauses.push('role = ?')
			params.push(filter.role)
		}
		if (filter?.status) {
			clauses.push('status = ?')
			params.push(filter.status)
		}
		if (filter?.anchorKind) {
			clauses.push('anchor_kind = ?')
			params.push(filter.anchorKind)
		}
		if (filter?.anchorId) {
			clauses.push('anchor_id = ?')
			params.push(filter.anchorId)
		}
		const rows = this.db
			.prepare(
				`SELECT * FROM session WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`,
			)
			.all(...params) as unknown as SessionRow[]
		return rows.map(mapSession)
	}

	updateSessionStatus(
		sessionId: string,
		status: SessionStatus,
		options?: { progress?: Record<string, unknown> | null; now?: number },
	): SessionRecord {
		const now = options?.now ?? Date.now()
		return this.transaction(() => {
			const existing = this.getSession(sessionId)
			if (!existing) {
				throw new DomainProjectError(
					'not_found',
					`Session not found: ${sessionId}`,
					sessionId,
				)
			}
			const progress =
				options?.progress !== undefined ? options.progress : existing.progress
			this.db
				.prepare(
					'UPDATE session SET status = ?, progress_json = ?, updated_at = ? WHERE session_id = ?',
				)
				.run(status, progress ? JSON.stringify(progress) : null, now, sessionId)
			return requireRecord(this.getSession(sessionId), 'Session', sessionId)
		})
	}

	markSessionSteered(
		sessionId: string,
		steered = true,
		now = Date.now(),
	): SessionRecord {
		const result = this.db
			.prepare(
				'UPDATE session SET steered = ?, updated_at = ? WHERE session_id = ?',
			)
			.run(steered ? 1 : 0, now, sessionId)
		if (Number(result.changes) === 0) {
			throw new DomainProjectError(
				'not_found',
				`Session not found: ${sessionId}`,
				sessionId,
			)
		}
		return requireRecord(this.getSession(sessionId), 'Session', sessionId)
	}

	setSessionInputHash(
		sessionId: string,
		inputHash: string | null,
		now = Date.now(),
	): SessionRecord {
		const result = this.db
			.prepare(
				'UPDATE session SET input_hash = ?, updated_at = ? WHERE session_id = ?',
			)
			.run(inputHash, now, sessionId)
		if (Number(result.changes) === 0) {
			throw new DomainProjectError(
				'not_found',
				`Session not found: ${sessionId}`,
				sessionId,
			)
		}
		return requireRecord(this.getSession(sessionId), 'Session', sessionId)
	}

	canReuseSessionStep(sessionId: string, expectedHash: string): boolean {
		const session = this.getSession(sessionId)
		return Boolean(
			session &&
				session.status === 'done' &&
				!session.steered &&
				session.inputHash !== null &&
				session.inputHash === expectedHash,
		)
	}

	appendSessionEntry(input: AppendSessionEntryInput): SessionEntryRecord {
		const entryId = input.entryId ?? randomUUID()
		const now = input.now ?? Date.now()
		return this.transaction(() => {
			const session = this.getSession(input.sessionId)
			if (!session) {
				throw new DomainProjectError(
					'not_found',
					`Session not found: ${input.sessionId}`,
					input.sessionId,
				)
			}
			// 跨会话同步保留实际执行者与来源，不能借用收件人正在进行的任务。
			const source = input.sourceSessionId
				? this.getSession(input.sourceSessionId)
				: session
			if (!source || source.workId !== session.workId)
				throw new DomainProjectError('not_found', '找不到同步消息所属的会话。')
			const actorRole = CREW_ROLES.find((role) => role === input.actor)
			const execution = input.executionId
				? undefined
				: (this.db
						.prepare(
							`SELECT e.task_id,e.execution_id,m.origin,m.focus_json,m.effective_at
				   FROM task_execution e LEFT JOIN session_entry m ON m.entry_id=e.task_id
				   WHERE e.session_id=? AND e.status='running' AND e.batch_id IS NULL
				   ORDER BY e.rowid DESC LIMIT 1`,
						)
						.get(source.sessionId) as
						| Pick<
								SessionEntryRow,
								| 'execution_id'
								| 'task_id'
								| 'origin'
								| 'focus_json'
								| 'effective_at'
						  >
						| undefined)
			const seqRow = this.db
				.prepare(
					'SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM session_entry WHERE session_id = ?',
				)
				.get(input.sessionId) as { next_seq: number }
			this.db
				.prepare(
					`INSERT INTO session_entry (
						entry_id, session_id, seq, kind, actor, focus_json, content_json, created_at,
						origin, executor_role, reply_to_entry_id, decision_ref, task_id, execution_id, effective_at
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					entryId,
					input.sessionId,
					seqRow.next_seq,
					input.kind,
					input.actor,
					input.focus
						? JSON.stringify(input.focus)
						: input.actor === 'user'
							? null
							: (execution?.focus_json ?? null),
					JSON.stringify(
						input.kind === 'message' &&
							input.actor === 'user' &&
							(input.effectiveAt === 'next_turn' ||
								input.effectiveAt === 'after_turn')
							? { ...input.content, queuedForModel: true }
							: input.content,
					),
					now,
					input.origin ??
						(input.actor === 'user' && input.kind !== 'message'
							? 'user'
							: (execution?.origin ?? source.origin)),
					input.executorRole ?? actorRole ?? source.role,
					input.replyToEntryId ?? null,
					input.decisionRef ? JSON.stringify(input.decisionRef) : null,
					input.taskId ?? execution?.task_id ?? null,
					input.executionId ?? execution?.execution_id ?? null,
					input.effectiveAt ?? execution?.effective_at ?? null,
				)
			this.db
				.prepare(`UPDATE session SET updated_at = ?, last_entry_id = ?, last_preview = (
					SELECT COALESCE(json_extract(content_json, '$.displaySummary'), json_extract(content_json,'$.card.summary'),
						json_extract(content_json,'$.summary'), CASE WHEN kind='message' THEN substr(json_extract(content_json,'$.message.content[0].text'),1,140) END, last_preview)
					FROM session_entry WHERE entry_id = ?
				) WHERE session_id = ?`)
				.run(now, entryId, entryId, input.sessionId)
			const row = this.db
				.prepare('SELECT * FROM session_entry WHERE entry_id = ?')
				.get(entryId) as unknown as SessionEntryRow
			return mapSessionEntry(row)
		})
	}

	getEntry(sessionId: string, seq?: number): SessionEntryRecord | undefined {
		const row = (
			seq === undefined
				? this.db
						.prepare(
							'SELECT * FROM session_entry WHERE session_id=? ORDER BY seq DESC LIMIT 1',
						)
						.get(sessionId)
				: this.db
						.prepare('SELECT * FROM session_entry WHERE session_id=? AND seq=?')
						.get(sessionId, seq)
		) as SessionEntryRow | undefined
		return row ? mapSessionEntry(row) : undefined
	}

	listSessionEntries(sessionId: string): SessionEntryRecord[] {
		const rows = this.db
			.prepare(
				'SELECT * FROM session_entry WHERE session_id = ? ORDER BY seq ASC',
			)
			.all(sessionId) as unknown as SessionEntryRow[]
		return rows.map(mapSessionEntry)
	}

	listTaskMessages(sessionId: string, taskId: string): SessionEntryRecord[] {
		const rows = this.db
			.prepare(
				"SELECT * FROM session_entry WHERE session_id=? AND task_id=? AND kind='message' ORDER BY seq",
			)
			.all(sessionId, taskId) as unknown as SessionEntryRow[]
		return rows.map(mapSessionEntry)
	}

	recordChange(input: {
		workId: string
		role: CrewRole
		anchorKind: AnchorKind
		anchorId: string
		title: string
		summary: string
		change: CardChange
	}) {
		const { workId, role, anchorKind, anchorId, title, summary, change } = input
		const session =
			this.findSessionByAnchor(workId, role, anchorKind, anchorId) ??
			this.createSession({
				workId,
				role,
				anchorKind,
				anchorId,
				title: summary,
				origin: 'user',
			})
		const card: UiCardDto = {
			kind: change.kind === 'image' ? 'asset_preview' : 'tool_result',
			status: 'success',
			title,
			summary,
			change,
		}
		return this.appendSessionEntry({
			sessionId: session.sessionId,
			kind: 'card',
			actor: 'user',
			content: { format: 'ui-card-v1', card },
		})
	}

	emitSyncEntry(input: EmitSyncEntryInput): SessionEntryRecord[] {
		const now = input.now ?? Date.now()
		return this.transaction(() => {
			const targetSessionIds = new Set<string>()
			if (input.sessionId) {
				const session = this.getSession(input.sessionId)
				if (session && session.workId === input.workId) {
					targetSessionIds.add(session.sessionId)
				}
			} else if (input.targetRole) {
				if (input.anchorKind !== undefined && input.anchorId !== undefined) {
					const session = this.findSessionByAnchor(
						input.workId,
						input.targetRole,
						input.anchorKind,
						input.anchorId,
					)
					if (session) {
						targetSessionIds.add(session.sessionId)
					}
				} else {
					const sessions = this.listSessions(input.workId, {
						role: input.targetRole,
						...(input.anchorKind ? { anchorKind: input.anchorKind } : {}),
						...(input.anchorId ? { anchorId: input.anchorId } : {}),
					})
					for (const session of sessions) {
						if (!session.sessionId.startsWith('manual:'))
							targetSessionIds.add(session.sessionId)
					}
				}
			}

			if (input.alsoNotifyProducer) {
				const workProducer = this.findSessionByAnchor(
					input.workId,
					'producer',
					'work',
					input.workId,
				)
				if (workProducer) {
					targetSessionIds.add(workProducer.sessionId)
				}
			}

			const created: SessionEntryRecord[] = []
			for (const sessionId of targetSessionIds) {
				created.push(
					this.appendSessionEntry({
						sessionId,
						kind: 'sync',
						sourceSessionId: input.sourceSessionId,
						executorRole:
							CREW_ROLES.find((role) => role === input.actor) ??
							input.targetRole,
						actor: input.actor,
						focus: input.focus ?? null,
						content: input.summary,
						now,
					}),
				)
			}
			return created
		})
	}
}
