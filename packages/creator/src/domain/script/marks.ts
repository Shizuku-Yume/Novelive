import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type ProjectDocument, projectFiles } from '@novelive/format/model'
import { builtInMarks } from '@novelive/format/script'
import { DomainProjectError } from '../project'

export type ProposedMark = {
	name: string
	css: string
	perChar: boolean
}

export type MarkSuggestion = ProposedMark & { id: string }

export const markProposalKind = 'custom-mark'
const RESERVED_MARKS = new Set<string>([
	...builtInMarks,
	'wait',
	'ruby',
	'speed',
])

type StoredMark = ProposedMark & { chapterId: string }
type Target = { workId: string; chapterId: string }
type MarkProjectReader = {
	database: DatabaseSync
	read<T>(file: ProjectDocument<T>): Promise<T>
}

export function isReservedMarkName(name: string): boolean {
	return RESERVED_MARKS.has(name)
}

export function pendingMarks(
	project: Pick<MarkProjectReader, 'database'>,
	{ workId, chapterId }: Target,
): MarkSuggestion[] {
	return project.database
		.prepare(
			`SELECT pending_id, payload FROM pending_action WHERE work_id = ? AND kind = ?
			AND chapter_id = ? ORDER BY rowid`,
		)
		.all(workId, markProposalKind, chapterId)
		.map(({ pending_id, payload }) => {
			const { name, css, perChar } = JSON.parse(String(payload)) as StoredMark
			return { id: String(pending_id), name, css, perChar }
		})
}

export async function replaceMarkSuggestions(
	project: MarkProjectReader,
	volumeId: string,
	target: Target,
	marks: readonly ProposedMark[],
) {
	const prepared = await prepareMarkSuggestions(
		project,
		volumeId,
		target,
		marks,
	)
	const db = project.database
	db.exec('BEGIN')
	try {
		writeMarkSuggestions(db, target, prepared)
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
}

export async function prepareMarkSuggestions(
	project: Pick<MarkProjectReader, 'read'>,
	volumeId: string,
	{ workId }: Target,
	marks: readonly ProposedMark[],
): Promise<ProposedMark[]> {
	for (const mark of marks) {
		if (isReservedMarkName(mark.name)) {
			throw new DomainProjectError(
				'conflict',
				`「${mark.name}」是内置剧本标签，不能作为自定义标记。`,
			)
		}
	}
	const customMarks = marks.length
		? (await project.read(projectFiles.work(volumeId, workId))).settings
				.customMarks
		: {}
	const names = new Set(Object.keys(customMarks))
	return marks.filter(({ name }) => {
		if (names.has(name)) return false
		names.add(name)
		return true
	})
}

export function writeMarkSuggestions(
	db: DatabaseSync,
	{ workId, chapterId }: Target,
	marks: readonly ProposedMark[],
): MarkSuggestion[] {
	const insert = db.prepare(
		'INSERT INTO pending_action (pending_id, work_id, kind, chapter_id, instruction, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
	)
	db.prepare(
		'DELETE FROM pending_action WHERE work_id = ? AND kind = ? AND chapter_id = ?',
	).run(workId, markProposalKind, chapterId)
	const created: MarkSuggestion[] = []
	for (const mark of marks) {
		const id = randomUUID()
		insert.run(
			id,
			workId,
			markProposalKind,
			chapterId,
			mark.name,
			JSON.stringify({ ...mark, chapterId } satisfies StoredMark),
			Date.now(),
		)
		created.push({ id, ...mark })
	}
	return created
}

export function discardMark(
	project: Pick<MarkProjectReader, 'database'>,
	workId: string,
	id: string,
) {
	project.database
		.prepare(
			'DELETE FROM pending_action WHERE work_id = ? AND kind = ? AND pending_id = ?',
		)
		.run(workId, markProposalKind, id)
}

export function discardAcceptedMarks(
	project: Pick<MarkProjectReader, 'database'>,
	workId: string,
	name: string,
) {
	project.database
		.prepare(
			`DELETE FROM pending_action WHERE work_id = ? AND kind = ?
			AND json_extract(payload, '$.name') = ?`,
		)
		.run(workId, markProposalKind, name)
}

/**
 * Keeps any pending `propose_marks` proposal & its `crew_item` aligned when
 * the creator resolves individual suggestions through `editor.resolveMark`.
 */
export function syncMarkProposalAfterResolve(
	db: DatabaseSync,
	workId: string,
	resolved: {
		suggestionId: string
		name: string
		accepted: boolean
		nextWorkRevision?: number
	},
) {
	const proposals = db
		.prepare(
			`SELECT proposal_id, summary_json, target_revision FROM proposal
			WHERE work_id = ? AND action_kind = 'propose_marks' AND status = 'pending'`,
		)
		.all(workId) as Array<{
		proposal_id: string
		summary_json: string
		target_revision: number
	}>
	for (const row of proposals) {
		const summary = JSON.parse(row.summary_json) as {
			payload?: {
				marks?: ProposedMark[]
				suggestionIds?: string[]
				acceptedCount?: number
			}
		}
		const payload = summary.payload
		if (!payload?.marks) continue
		const hadSuggestion =
			payload.suggestionIds?.includes(resolved.suggestionId) ||
			(resolved.accepted && payload.marks.some((m) => m.name === resolved.name))
		if (!hadSuggestion) continue
		const remainingMarks = payload.marks.filter((m) => m.name !== resolved.name)
		const remainingIds = (payload.suggestionIds ?? []).filter(
			(id) =>
				id !== resolved.suggestionId &&
				db
					.prepare(
						'SELECT 1 FROM pending_action WHERE work_id = ? AND kind = ? AND pending_id = ?',
					)
					.get(workId, markProposalKind, id),
		)
		const acceptedCount =
			(payload.acceptedCount ?? 0) + (resolved.accepted ? 1 : 0)
		if (remainingMarks.length === 0 || remainingIds.length === 0) {
			const status = acceptedCount > 0 ? 'approved' : 'rejected'
			db.prepare(
				"UPDATE proposal SET status = ?, resolved_at = ? WHERE proposal_id = ? AND status = 'pending'",
			).run(status, Date.now(), row.proposal_id)
			db.prepare(
				"UPDATE crew_item SET status = 'resolved' WHERE work_id = ? AND source_kind = 'proposal' AND source_id = ?",
			).run(workId, row.proposal_id)
		} else {
			const nextRev = resolved.nextWorkRevision ?? row.target_revision
			const nextSummary = {
				...summary,
				payload: {
					...payload,
					marks: remainingMarks,
					suggestionIds: remainingIds,
					acceptedCount,
				},
			}
			db.prepare(
				`UPDATE proposal SET summary_json = ?, target_revision = ?, result_revision = ?,
				result_ref = json_object('id', target_id, 'kind', target_kind, 'revision', ?)
				WHERE proposal_id = ?`,
			).run(
				JSON.stringify(nextSummary),
				nextRev,
				nextRev,
				nextRev,
				row.proposal_id,
			)
		}
	}
}
