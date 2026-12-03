import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Message } from '@earendil-works/pi-ai'
import type {
	CommandInput,
	CommandOutput,
	Proposal,
	RewriteProposal,
} from '../contract'
import { subtaskRoles } from '../contract'
import { markProposalKind } from '../editor/marks'
import { parseStoredSummary, summaryText } from './compaction'
import type { JobOutcome } from './tools'

export type Snapshot = CommandOutput<'chat.get'>
export type Entry = Snapshot['entries'][number]
export type ChatMessage = Extract<Entry, { kind: 'message' }>
export type Part = ChatMessage['parts'][number]
export type Attachment = CommandOutput<'chat.attach'>
export type Position = CommandInput<'chat.send'>['position']
export type Turn = Extract<Message, { role: 'assistant' | 'toolResult' }>[]

type Row = { id: string; parentId: string | null; at: number }
type EntryRow = Row &
	(
		| {
				kind: 'message'
				data: {
					role: ChatMessage['role']
					parts: Part[]
					status?: ChatMessage['status']
					error?: ChatMessage['error']
					turn?: Turn
					position?: Position
				}
		  }
		| {
				kind: 'compaction'
				data: {
					summary: unknown
					pendingProposalIds?: string[]
					turnOffset?: number
				}
		  }
	)
export type ProposalSource = {
	path: string
	revision: string
	entry?: { kind: string; id: string }
	bases?: { kind: string; id: string; revision: string }[]
}
type ProposalData = Pick<Proposal, 'chapterIds' | 'payload'> & {
	rewrite?: RewriteProposal
	source?: ProposalSource
	job?: JobData | null
}
type JobData = { jobId: string; outcome?: JobOutcome; stopped?: boolean }
type JobRow = {
	proposalId: string
	sessionId: string
	startedAt: number
}
type ProposalRow = Omit<Proposal, 'chapterIds' | 'payload' | 'feedback'> & {
	data: string
	feedback: string | null
	toolCallId: string | null
}
const timestamp = (at: number) => new Date(at).toISOString()
const sessionFields = `work_id AS workId, session_id AS sessionId, title,
	strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch') AS updatedAt`
const proposalFields = `work_id AS workId, proposal_id AS id, session_id AS sessionId,
	prompt, status, feedback, payload AS data, tool_call_id AS toolCallId`

export function chatError(
	code: 'not_found' | 'stale_revision' | 'invalid_config',
	message: string,
) {
	return Object.assign(new Error(message), { code })
}

export function approvePending(
	db: DatabaseSync,
	{ id, workId }: Proposal,
	rewrite?: RewriteProposal,
) {
	const result = rewrite ? JSON.stringify(rewrite) : null
	const { changes } = db
		.prepare(`UPDATE proposal SET status = 'approved', resolved_at = ?,
			payload = CASE WHEN ? IS NULL THEN payload ELSE json_set(payload, '$.rewrite', json(?)) END
			WHERE proposal_id = ? AND work_id = ? AND status = 'pending'`)
		.run(Date.now(), result, result, id, workId)
	if (!changes) throw chatError('stale_revision', '提议已处理')
}

/**
 * Process-global set of assistant entry ids whose generation is in flight in
 * this process — the chat analogue of `liveAgentRunIds`. A placeholder row
 * matches the crash shape (no parts, no turn, no status) for the whole window
 * between its insertion and the first save, so a second service sharing the
 * database must not mistake a live turn for a crashed one.
 */
const liveEntryIds = new Set<string>()

export class ChatStore {
	constructor(
		private readonly db: DatabaseSync,
		readonly workId: string,
	) {}

	private transaction<T>(run: () => T): T {
		this.db.exec('BEGIN IMMEDIATE')
		try {
			const result = run()
			this.db.exec('COMMIT')
			return result
		} catch (error) {
			this.db.exec('ROLLBACK')
			throw error
		}
	}

	list() {
		// 每个会话携带进行中的工作流计数：面板删除非当前会话时也能如实警示
		// （chat.jobs 只查当前打开的会话，列表是这里唯一的横向信息渠道）。
		return this.db
			.prepare(`SELECT ${sessionFields},
			(SELECT COUNT(*) FROM proposal
				WHERE proposal.work_id = session.work_id AND proposal.session_id = session.session_id
				AND proposal.status = 'approved'
				AND json_type(proposal.payload, '$.job') = 'object'
				AND json_type(proposal.payload, '$.job.outcome') IS NULL
				AND json_extract(proposal.payload, '$.job.stopped') IS NOT 1) AS pendingJobs
			FROM session
			WHERE work_id = ? AND role = 'main' ORDER BY updated_at DESC, rowid DESC`)
			.all(this.workId) as Snapshot['session'][]
	}

	create(title: string) {
		const id = randomUUID()
		const now = Date.now()
		this.db
			.prepare(`INSERT INTO session (session_id, work_id, role, title, created_at, updated_at)
			VALUES (?, ?, 'main', ?, ?, ?)`)
			.run(id, this.workId, title, now, now)
		return this.session(id)
	}

	session(id: string) {
		const session = this.db
			.prepare(`SELECT ${sessionFields} FROM session
			WHERE session_id = ? AND work_id = ? AND role = 'main'`)
			.get(id, this.workId)
		if (!session) throw chatError('not_found', '会话不存在')
		return session as Snapshot['session']
	}

	rename(id: string, title: string) {
		this.session(id)
		this.db
			.prepare(
				'UPDATE session SET title = ?, updated_at = ? WHERE session_id = ?',
			)
			.run(title, Date.now(), id)
		return this.session(id)
	}

	delete(id: string) {
		this.session(id)
		return this.transaction(() => {
			// Keep the approval audit, but detached pending cards must not be actionable.
			this.db
				.prepare(`UPDATE proposal SET session_id = NULL, status = 'rejected',
				feedback = '会话已删除', resolved_at = ? WHERE session_id = ? AND status = 'pending'`)
				.run(Date.now(), id)
			this.db
				.prepare('UPDATE proposal SET session_id = NULL WHERE session_id = ?')
				.run(id)
			this.db.prepare('DELETE FROM session_entry WHERE session_id = ?').run(id)
			this.db.prepare('DELETE FROM session WHERE session_id = ?').run(id)
		})
	}

	entries(id: string): EntryRow[] {
		return this.db
			.prepare(`SELECT entry_id AS id, parent_id AS parentId, at, kind, content
			FROM session_entry WHERE session_id = ? AND kind IN ('message', 'compaction')
			ORDER BY rowid`)
			.all(id)
			.map(
				({ content, ...row }) =>
					({ ...row, data: JSON.parse(String(content)) }) as EntryRow,
			)
	}

	private insert(id: string, entry: EntryRow) {
		this.db
			.prepare(`INSERT INTO session_entry (session_id, entry_id, parent_id, kind, at, content)
			VALUES (?, ?, ?, ?, ?, ?)`)
			.run(
				id,
				entry.id,
				entry.parentId,
				entry.kind,
				entry.at,
				JSON.stringify(entry.data),
			)
	}

	start(
		id: string,
		user: Extract<EntryRow, { kind: 'message' }>,
		assistant: ChatMessage,
		expectedHeadId: string | null,
	) {
		this.transaction(() => {
			const head = this.db
				.prepare(`SELECT entry_id AS id FROM session_entry
				WHERE session_id = ? AND kind = 'message' ORDER BY rowid DESC LIMIT 1`)
				.get(id)
			if ((head?.id ?? null) !== expectedHeadId)
				throw chatError('stale_revision', '会话分支已更新，请刷新后重试')
			this.insertTurn(id, user, assistant)
		})
	}

	private insertTurn(
		id: string,
		user: Extract<EntryRow, { kind: 'message' }>,
		assistant: ChatMessage,
	) {
		this.insert(id, user)
		liveEntryIds.add(assistant.id)
		this.insert(id, {
			...assistant,
			at: Date.parse(assistant.at),
			data: { role: 'assistant', parts: [] },
		})
		this.db
			.prepare('UPDATE session SET updated_at = ? WHERE session_id = ?')
			.run(Date.now(), id)
	}

	/**
	 * Finalize assistant placeholders left over from a process crash: the row
	 * was inserted before generation started, and the terminal write in
	 * turn.ts never ran, so it carries no parts and no status and would read
	 * as a completed blank reply. `interrupted` is the same terminal shape
	 * turn.ts gives a run that died before producing any content. Entries
	 * whose generation is live in this process are skipped: a second service
	 * sharing the database must not mistake them for crash leftovers.
	 */
	interruptUnfinished() {
		const unfinished = this.db
			.prepare(`SELECT session_id AS sessionId, entry_id AS entryId, content
			FROM session_entry WHERE kind = 'message'
			AND json_extract(content, '$.role') = 'assistant'
			AND json_extract(content, '$.status') IS NULL
			AND json_array_length(json_extract(content, '$.parts')) = 0
			AND json_extract(content, '$.turn') IS NULL`)
			.all() as { sessionId: string; entryId: string; content: string }[]
		const update = this.db.prepare(
			'UPDATE session_entry SET content = ? WHERE session_id = ? AND entry_id = ?',
		)
		this.transaction(() => {
			for (const row of unfinished) {
				if (liveEntryIds.has(row.entryId)) continue
				const data = JSON.parse(row.content) as Record<string, unknown>
				data.status = 'interrupted'
				update.run(JSON.stringify(data), row.sessionId, row.entryId)
			}
		})
	}

	jobs() {
		// A missing job was never registered; JSON null marks a delivered result.
		this.db
			.prepare(`UPDATE proposal SET payload = json_insert(
				proposal.payload, '$.job', json_object('jobId', proposal.kind || ':' || resynthesis_job.volume_id)
			)
			FROM resynthesis_job
			WHERE proposal.work_id = ? AND proposal.kind = 'resynthesizeVolume'
			AND proposal.status = 'approved' AND proposal.session_id IS NOT NULL
			AND json_type(proposal.payload, '$.job') IS NULL
			AND resynthesis_job.proposal_id = proposal.proposal_id
			AND resynthesis_job.work_id = proposal.work_id
			AND resynthesis_job.volume_id = json_extract(proposal.payload, '$.payload.volumeId')`)
			.run(this.workId)
		const rows = this.db
			.prepare(`SELECT proposal_id AS proposalId, session_id AS sessionId,
				resolved_at AS startedAt, json_extract(payload, '$.job') AS job
				FROM proposal WHERE work_id = ? AND status = 'approved'
				AND session_id IS NOT NULL AND json_type(payload, '$.job') = 'object'
				ORDER BY resolved_at, rowid`)
			.all(this.workId) as (JobRow & { job: string })[]
		return rows.map(({ job, ...row }) => ({
			...(JSON.parse(job) as JobData),
			...row,
		}))
	}

	finishJob(proposalId: string, outcome: JobOutcome) {
		// `stopped` 是持久标记（§7.4）：已停止的行即使 watcher 晚归也不再
		// 写入结局——守卫 abort 竞态之外的恢复路径（重启后不应复活的任务）。
		return (
			this.db
				.prepare(`UPDATE proposal SET payload = json_set(payload, '$.job.outcome', json(?))
				WHERE work_id = ? AND proposal_id = ? AND session_id IS NOT NULL
				AND status = 'approved' AND json_type(payload, '$.job') = 'object'
				AND json_type(payload, '$.job.outcome') IS NULL
				AND json_extract(payload, '$.job.stopped') IS NOT 1`)
				.run(JSON.stringify(outcome), this.workId, proposalId).changes > 0
		)
	}

	/**
	 * Project every job row of one session into the creator-facing shape used
	 * by `chat.jobs` and the `chat.job` event: `pending` while the workflow
	 * runs, its terminal outcome afterwards, `stopped` once the watcher was
	 * aborted or the session deleted (`stopped` wins over a late outcome —
	 * the honest state after a stop, since production-side cancellation
	 * cannot be confirmed from the chat service).
	 */
	sessionJobs(sessionId: string) {
		const rows = this.db
			.prepare(`SELECT proposal_id AS proposalId, resolved_at AS startedAt,
				json_extract(payload, '$.job') AS job
				FROM proposal WHERE work_id = ? AND session_id = ?
				AND status = 'approved' AND json_type(payload, '$.job') IS NOT NULL
				ORDER BY resolved_at, rowid`)
			.all(this.workId, sessionId) as {
			proposalId: string
			startedAt: number
			job: string
		}[]
		const jobs: {
			proposalId: string
			sessionId: string
			jobId: string
			startedAt: string
			status: 'pending' | 'done' | 'failed' | 'cancelled' | 'stopped'
			summary?: string
		}[] = []
		for (const row of rows) {
			const data = JSON.parse(row.job) as {
				jobId?: string
				outcome?: JobOutcome
				stopped?: boolean
			} | null
			if (!data || typeof data.jobId !== 'string') continue
			const outcome = data.outcome
			const status = data.stopped
				? ('stopped' as const)
				: outcome
					? outcome.status
					: ('pending' as const)
			jobs.push({
				proposalId: row.proposalId,
				sessionId,
				jobId: data.jobId,
				startedAt: timestamp(row.startedAt),
				status,
				...(outcome?.summary ? { summary: outcome.summary } : {}),
			})
		}
		return jobs
	}

	sessionJob(proposalId: string, sessionId: string) {
		return this.sessionJobs(sessionId).find(
			(job) => job.proposalId === proposalId,
		)
	}

	/** Terminal states a watcher abort may not overwrite with a late outcome. */
	abortJob(proposalId: string) {
		return (
			this.db
				.prepare(`UPDATE proposal SET payload = json_set(payload, '$.job.stopped', 1)
				WHERE work_id = ? AND proposal_id = ? AND session_id IS NOT NULL
				AND status = 'approved' AND json_type(payload, '$.job') = 'object'
				AND json_type(payload, '$.job.outcome') IS NULL`)
				.run(this.workId, proposalId).changes > 0
		)
	}

	stopSessionJobs(sessionId: string) {
		this.db
			.prepare(`UPDATE proposal SET payload = json_set(payload, '$.job.stopped', 1)
			WHERE work_id = ? AND session_id = ? AND status = 'approved'
			AND json_type(payload, '$.job') = 'object'
			AND json_type(payload, '$.job.outcome') IS NULL`)
			.run(this.workId, sessionId)
	}

	startJobResult(sessionId: string) {
		return this.transaction(() => {
			this.session(sessionId)
			const job = this.db
				.prepare(`SELECT proposal_id AS id, json_extract(payload, '$.job') AS data
					FROM proposal WHERE work_id = ? AND status = 'approved' AND session_id = ?
					AND json_type(payload, '$.job.outcome') = 'object'
					AND json_extract(payload, '$.job.stopped') IS NOT 1
					ORDER BY resolved_at, rowid LIMIT 1`)
				.get(this.workId, sessionId)
			if (!job) return undefined
			const head = this.db
				.prepare(`SELECT entry_id AS id, json_extract(content, '$.role') AS role
					FROM session_entry WHERE session_id = ? AND kind = 'message'
					ORDER BY rowid DESC LIMIT 1`)
				.get(sessionId) as { id: string; role: string } | undefined
			if (head && head.role !== 'assistant') return null
			const { jobId, outcome } = JSON.parse(String(job.data)) as {
				jobId: string
				outcome: JobOutcome
			}
			const parts: Part[] = [
				{
					type: 'text',
					text: `<job-result job="${jobId}" status="${outcome.status}">${outcome.summary}</job-result>`,
				},
			]
			const at = Date.now()
			const parentId = head?.id ?? null
			const userId = randomUUID()
			const message: ChatMessage = {
				id: randomUUID(),
				parentId: userId,
				at: timestamp(at),
				kind: 'message',
				role: 'assistant',
				parts: [],
			}
			this.insertTurn(
				sessionId,
				{
					id: userId,
					parentId,
					at,
					kind: 'message',
					data: { role: 'user', parts },
				},
				message,
			)
			this.db
				.prepare(
					"UPDATE proposal SET payload = json_set(payload, '$.job', NULL) WHERE proposal_id = ?",
				)
				.run(job.id)
			return { message, parentId, parts, at }
		})
	}

	save(id: string, message: ChatMessage, turn: Turn) {
		liveEntryIds.delete(message.id)
		this.db
			.prepare(
				`UPDATE session_entry SET content = ? WHERE session_id = ? AND entry_id = ?`,
			)
			.run(
				JSON.stringify({
					role: 'assistant',
					parts: message.parts,
					status: message.status,
					...(message.error ? { error: message.error } : {}),
					turn,
				}),
				id,
				message.id,
			)
	}

	compact(
		id: string,
		parentId: string,
		summary: unknown,
		pendingProposalIds: string[],
		turnOffset?: number,
	) {
		this.insert(id, {
			id: randomUUID(),
			parentId,
			at: Date.now(),
			kind: 'compaction',
			data: { summary, pendingProposalIds, turnOffset },
		})
	}

	attach(id: string, attachment: Attachment) {
		this.db
			.prepare(`INSERT INTO session_entry (session_id, entry_id, kind, at, content)
			VALUES (?, ?, 'custom', ?, ?)`)
			.run(id, attachment.id, Date.now(), JSON.stringify(attachment))
	}

	attachments(id: string): Attachment[] {
		return this.db
			.prepare(
				`SELECT content FROM session_entry WHERE session_id = ? AND kind = 'custom'`,
			)
			.all(id)
			.map(({ content }) => JSON.parse(String(content)) as Attachment)
	}

	recordProposal(
		proposal: Proposal,
		toolCallId: string,
		message: ChatMessage,
		turn: Turn,
	) {
		this.transaction(() => {
			const { id, sessionId, prompt, payload, chapterIds } = proposal
			this.db
				.prepare(`INSERT INTO proposal (proposal_id, work_id, session_id, tool_call_id, kind, prompt, payload, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
				.run(
					id,
					this.workId,
					sessionId,
					toolCallId,
					payload.kind,
					prompt,
					JSON.stringify({ chapterIds, payload }),
					Date.now(),
				)
			if (sessionId) this.save(sessionId, message, turn)
		})
	}

	recordStandaloneProposal(proposal: Proposal, source: ProposalSource) {
		const { id, prompt, payload, chapterIds } = proposal
		this.db
			.prepare(`INSERT OR IGNORE INTO proposal (proposal_id, work_id, kind, prompt, payload, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`)
			.run(
				id,
				this.workId,
				payload.kind,
				prompt,
				JSON.stringify({ chapterIds, payload, source }),
				Date.now(),
			)
		return this.proposal(id)
	}

	proposal(id: string) {
		const row = this.db
			.prepare(
				`SELECT ${proposalFields} FROM proposal WHERE proposal_id = ? AND work_id = ? AND kind != ?`,
			)
			.get(id, this.workId, markProposalKind) as ProposalRow | undefined
		if (!row) throw chatError('not_found', '提议不存在')
		const { data, feedback, toolCallId, ...base } = row
		const { payload, chapterIds, rewrite, source } = JSON.parse(
			data,
		) as ProposalData
		return {
			proposal: {
				...base,
				payload,
				chapterIds,
				...(feedback === null ? {} : { feedback }),
			},
			rewrite,
			source,
			toolCallId,
		}
	}

	resolve(
		proposal: Proposal,
		status: 'approved' | 'rejected',
		feedback?: string,
		rewrite?: RewriteProposal,
		job?: JobData,
	) {
		const { chapterIds, payload, id } = proposal
		const { source } = this.proposal(id)
		const { changes } = this.db
			.prepare(`UPDATE proposal SET status = ?, feedback = ?, payload = ?, resolved_at = ?
			WHERE proposal_id = ? AND work_id = ? AND status = 'pending'`)
			.run(
				status,
				feedback ?? null,
				JSON.stringify({ chapterIds, payload, rewrite, source, job }),
				Date.now(),
				id,
				this.workId,
			)
		if (job && changes === 0)
			this.db
				.prepare(`UPDATE proposal SET payload = json_insert(payload, '$.job', json(?))
					WHERE proposal_id = ? AND work_id = ? AND status = 'approved' AND session_id IS NOT NULL`)
				.run(JSON.stringify(job), id, this.workId)
		return this.proposal(id)
	}

	project(row: EntryRow): Entry {
		const entry = { id: row.id, parentId: row.parentId, at: timestamp(row.at) }
		return row.kind === 'compaction'
			? {
					...entry,
					kind: row.kind,
					summary: summaryText(parseStoredSummary(row.data.summary)),
				}
			: {
					...entry,
					kind: row.kind,
					role: row.data.role,
					parts: this.hydrate(row.data.parts, false),
					...(row.data.status ? { status: row.data.status } : {}),
					...(row.data.error ? { error: row.data.error } : {}),
				}
	}

	hydrate(parts: Part[], streaming: boolean): Part[] {
		return parts.map((part) =>
			part.type === 'proposal'
				? {
						...part,
						proposal: this.proposal(part.proposal.id).proposal,
						rewrite: this.proposal(part.proposal.id).rewrite,
					}
				: normalizeSubtask(part, streaming),
		)
	}
}

export function lineage(rows: EntryRow[], headId: string | null) {
	const messages = new Map(
		rows.filter((row) => row.kind === 'message').map((row) => [row.id, row]),
	)
	const path = []
	for (let id = headId; id !== null; ) {
		const row = messages.get(id)
		if (!row) throw chatError('not_found', '会话分支不存在')
		path.push(row)
		id = row.parentId
	}
	return path.reverse()
}

type SubtaskRole = (typeof subtaskRoles)[number]

/**
 * 旧版存档的子任务没有 `role` 字段，角色存在 `label` 里；
 * 读入时归一化为新形状，保证 chat.get 输出始终过契约校验。
 */
function normalizeSubtask(part: Part, streaming: boolean): Part {
	if (part.type !== 'subtask') return part
	type Subtask = Extract<Part, { type: 'subtask' }>
	let subtask: Subtask
	if ('role' in part) {
		subtask = part as Subtask
	} else {
		// 旧形状：label 存的是角色枚举值
		const { label, ...rest } = part as Omit<Subtask, 'role'>
		const role = subtaskRoles.includes(label as SubtaskRole)
			? (label as SubtaskRole)
			: 'investigator'
		subtask = { ...rest, role, label: role }
	}
	return !streaming && subtask.status === 'running'
		? { ...subtask, status: 'cancelled' }
		: subtask
}
