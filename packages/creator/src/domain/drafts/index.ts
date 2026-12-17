import { randomUUID } from 'node:crypto'
import type {
	CommandInput,
	DraftContent,
	DraftKey,
	DraftRecord,
} from '../../contract'
import { type DomainProject, DomainProjectError } from '../project'
import { hasMessage, requireSession, validateContext } from '../sessions'

function params(key: DraftKey) {
	return [
		key.workId,
		key.kind,
		key.ownerId,
		key.partId ?? '',
		JSON.stringify(key.baseRevision),
	]
}
const match =
	'work_id=? AND kind=? AND owner_id=? AND part_id=? AND base_revision=?'

export function getDraft(
	project: DomainProject,
	key: DraftKey,
): DraftRecord | null {
	const row = project.database
		.prepare(`SELECT * FROM crew_draft WHERE ${match}`)
		.get(...params(key))
	if (!row) return null
	return {
		workId: key.workId,
		kind: key.kind,
		ownerId: key.ownerId,
		partId: key.partId,
		baseRevision: key.baseRevision,
		draftId: String(row.draft_id),
		updatedAt: Number(row.updated_at),
		...(row.base_fields
			? {
					baseFields: JSON.parse(String(row.base_fields)) as Record<
						string,
						string
					>,
				}
			: {}),
		content: JSON.parse(String(row.content)) as DraftContent,
	}
}

export function discardDraft(
	project: DomainProject,
	key: CommandInput<'crew.draft.discard'>,
) {
	const { expected } = key
	const version = expected ? ' AND draft_id=? AND updated_at=?' : ''
	return Boolean(
		project.database
			.prepare(`DELETE FROM crew_draft WHERE ${match}${version}`)
			.run(
				...params(key),
				...(expected ? [expected.draftId, expected.updatedAt] : []),
			).changes,
	)
}

export function putDraft(
	project: DomainProject,
	input: CommandInput<'crew.draft.put'>,
): DraftRecord {
	return project.store.runInTransaction(() => {
		const previous = getDraft(project, input)
		const { workId, ownerId, kind, content } = input
		const bound =
			kind === 'session' &&
			previous &&
			hasMessage(previous.content) &&
			!input.retarget
				? previous.content
				: undefined
		const next = bound
			? {
					...content,
					focus: bound.focus,
					page: bound.page,
					decisionRef: bound.decisionRef,
					replyToEntryId: bound.replyToEntryId,
				}
			: content
		if (kind === 'session') {
			requireSession(project, workId, ownerId)
			validateContext(project, workId, ownerId, next)
		}
		const bases =
			input.baseFields ??
			(kind !== 'session' && content.edits
				? Object.fromEntries(
						content.edits.flatMap(({ sceneId, edit }) =>
							'previous' in edit
								? [
										[
											sceneId + ':' + edit.lineId + ':' + edit.kind,
											edit.previous,
										],
									]
								: [],
						),
					)
				: undefined)
		const draftId =
			previous && !input.retarget ? previous.draftId : randomUUID()
		const updatedAt = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1)
		project.database
			.prepare(`INSERT INTO crew_draft (work_id,kind,owner_id,part_id,base_revision,draft_id,base_fields,content,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(work_id,kind,owner_id,part_id,base_revision) DO UPDATE SET
			draft_id=excluded.draft_id,content=excluded.content,updated_at=excluded.updated_at,
 base_fields=CASE WHEN crew_draft.draft_id=excluded.draft_id THEN coalesce(crew_draft.base_fields,excluded.base_fields) ELSE excluded.base_fields END`)
			.run(
				...params(input),
				draftId,
				bases ? JSON.stringify(bases) : null,
				JSON.stringify(next),
				updatedAt,
			)
		const saved = getDraft(project, input)
		if (!saved) throw new DomainProjectError('not_found', '草稿未写入。')
		return saved
	})
}

type SessionDraftTarget = NonNullable<
	CommandInput<'session.attachment.upload'>['draft']
>

export function sessionDraft(
	project: DomainProject,
	{ workId, sessionId, ref }: SessionDraftTarget,
) {
	const draft = getDraft(project, {
		...ref,
		workId,
		ownerId: sessionId,
		kind: 'session',
	})
	if (!draft || draft.draftId !== ref.draftId)
		throw new DomainProjectError('conflict', '原草稿已发送、放弃或更换了对象。')
	return draft
}

export function attachToDraft(
	project: DomainProject,
	target: SessionDraftTarget,
	path: string,
	original: DraftRecord,
) {
	project.store.runInTransaction(() => {
		const draft = sessionDraft(project, target)
		// 上传开始时若为空稿，落盘前的页面切换也不能改变图的归属。
		const pinned = original.content
		const { focus, page, replyToEntryId, decisionRef } = pinned
		const current = draft.content
		if (
			hasMessage(current) &&
			!hasMessage(pinned) &&
			JSON.stringify([focus, page, replyToEntryId, decisionRef]) !==
				JSON.stringify([
					current.focus,
					current.page,
					current.replyToEntryId,
					current.decisionRef,
				])
		)
			throw new DomainProjectError('conflict', '上传期间已改为起草其他对象。')
		putDraft(project, {
			...draft,
			content: {
				...current,
				focus,
				page,
				replyToEntryId,
				decisionRef,
				attachmentPaths: [...(current.attachmentPaths ?? []), path],
			},
		})
	})
}

export function consumeDraft(project: DomainProject, sent: DraftRecord) {
	const current = getDraft(project, sent)
	if (!current || current.draftId !== sent.draftId)
		throw new DomainProjectError('conflict', '待发送的草稿已经更换或被丢弃。')
	discardDraft(project, { ...sent, expected: sent })
}
