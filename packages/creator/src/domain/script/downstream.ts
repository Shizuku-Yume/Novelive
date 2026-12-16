import type { DomainProject, SessionRecord } from '../project'

export type DownstreamRole =
	| 'director'
	| 'painter'
	| 'art_supervisor'
	| 'reviewer'

export interface DownstreamActiveSession {
	sessionId: string
	role: DownstreamRole
	anchorKind: string
	anchorId: string
	status: 'running'
}

export interface DownstreamConflict {
	chapterId: string
	workId: string
	chapterRevision: number
	activeSessions: DownstreamActiveSession[]
	requiresProducerDecision: boolean
}

function isDownstreamMatch(
	session: SessionRecord,
	chapterId: string,
	relatedAssetIds: ReadonlySet<string>,
): session is SessionRecord & { role: DownstreamRole; status: 'running' } {
	if (session.status !== 'running') return false
	if (session.role === 'director' || session.role === 'reviewer') {
		return session.anchorKind === 'chapter' && session.anchorId === chapterId
	}
	if (session.role === 'painter' || session.role === 'art_supervisor') {
		if (session.anchorKind === 'chapter' && session.anchorId === chapterId) {
			return true
		}
		if (session.anchorKind === 'cg' && session.anchorId === chapterId) {
			return true
		}
		if (
			relatedAssetIds.size > 0 &&
			(session.anchorKind === 'character' ||
				session.anchorKind === 'location' ||
				session.anchorKind === 'cg') &&
			relatedAssetIds.has(session.anchorId)
		) {
			return true
		}
	}
	return false
}

export function detectActiveDownstream(
	project: DomainProject,
	workId: string,
	chapterId: string,
	options?: { relatedAssetIds?: readonly string[] },
): DownstreamConflict {
	const running = project.store.listSessions(workId, { status: 'running' })
	const chapterRevision =
		project.store.getChapter(workId, chapterId)?.revision ?? 0
	const relatedAssetIds = new Set(options?.relatedAssetIds ?? [])

	const activeSessions: DownstreamActiveSession[] = []
	for (const session of running) {
		if (!isDownstreamMatch(session, chapterId, relatedAssetIds)) continue
		activeSessions.push({
			sessionId: session.sessionId,
			role: session.role,
			anchorKind: session.anchorKind,
			anchorId: session.anchorId,
			status: 'running',
		})
	}

	return {
		chapterId,
		workId,
		chapterRevision,
		activeSessions,
		requiresProducerDecision: activeSessions.length > 0,
	}
}
