import type { CrewAlertEvent } from '@novelive/creator/contract'

export interface ProductionSnapshotLike {
	workId: string
	blockedChapterId?: string
	chapters: readonly {
		chapterId: string
		status: string
		step?: string
		issue?: { kind: string }
	}[]
}

/**
 * Pure deep-link builders for system-notification clicks. Every target is a
 * shell route the renderer can navigate to directly; legacy routes
 * (`/confirm`, `/production`, `/visual`) no longer exist in the shell, so
 * nothing here — or in `remapLegacyNotificationPath` — may produce them.
 *
 * Anchor query values keep the `<kind>:<id>` colon literal and encode the
 * parts: query parsing (`URLSearchParams`) treats the colon as-is, and the
 * crew page splits kind/id on it.
 */

type CrewAlertPayload = CrewAlertEvent['payload']

function anchorParam(anchorKind: string, anchorId: string): string {
	return `${encodeURIComponent(anchorKind)}:${encodeURIComponent(anchorId)}`
}

// Contract for the shell: resolve (workId, alertId) again on click. The
// serialized Route is a delivery snapshot, never authority to act on an item.
export function resolveCrewAlertDeepLink(alert: CrewAlertPayload): string {
	const { route, alertId, workId, itemId } = alert
	if (route.workId !== workId || route.itemId !== itemId)
		throw new Error('Notification and route refer to different works or items.')
	const params = new URLSearchParams({
		alert: alertId,
		target: JSON.stringify(route),
	})
	if (itemId) params.set('item', itemId)
	if (route.role) params.set('role', route.role)
	if (route.sessionId) params.set('session', route.sessionId)
	if (route.cardId) params.set('card', route.cardId)
	if (route.proposalId) params.set('proposal', route.proposalId)
	if (route.chapterId) params.set('chapter', route.chapterId)
	if (route.anchorKind && route.anchorId)
		params.set('anchor', route.anchorKind + ':' + route.anchorId)
	const path = route.view === 'play' ? 'play' : 'crew'
	return `/work/${encodeURIComponent(workId)}/${path}?${params.toString()}`
}

/**
 * Deep link for a snapshot-diff notification. The snapshot diff knows the
 * kind of attention but not the crew session/card ids, so the target is the
 * role's crew view (or the Player) with whatever anchor the diff inferred.
 * Never produces `/confirm`, `/production`, `/visual` or a bare `/work/:id`.
 */
export function resolveSnapshotDeepLink(
	kind: 'confirm' | 'attention' | 'done' | 'chapter',
	workId: string,
	context?: {
		role?: string
		chapterId?: string
		anchorKind?: string
		anchorId?: string
		cardId?: string
	},
): string {
	const id = encodeURIComponent(workId)
	switch (kind) {
		case 'confirm':
			return `/work/${id}/crew?role=producer&card=${encodeURIComponent(context?.cardId ?? 'confirm')}`
		case 'attention': {
			let path = `/work/${id}/crew?role=${encodeURIComponent(context?.role ?? 'producer')}`
			if (context?.anchorKind && context.anchorId)
				path += `&anchor=${anchorParam(context.anchorKind, context.anchorId)}`
			return path
		}
		case 'done':
			return `/work/${id}/play`
		case 'chapter':
			return `/work/${id}/play${
				context?.chapterId
					? `?chapter=${encodeURIComponent(context.chapterId)}`
					: ''
			}`
	}
}

// Art-side failures route to the painter regardless of the producing step:
// a placeholder or a pick-me image is never the writer's problem.
const painterIssueKinds: Record<string, true> = {
	placeholder: true,
	image_needs_pick: true,
	portrait_framing: true,
	matting_unavailable: true,
}

/**
 * Best-effort owning role for an attention notification raised from a
 * production-snapshot diff: the snapshot carries no crew session metadata,
 * so the step/issue shape of the chapter is all there is. Everything
 * anchors the chapter in the owning role's Session except the work-level
 * preparation failure, which is the archivist's import anchor.
 */
export function inferAttentionRoleFromSnapshot(
	snapshot: ProductionSnapshotLike,
	chapter?: ProductionSnapshotLike['chapters'][number],
): { role: string; anchorKind: string; anchorId: string } {
	if (chapter) {
		const anchor = { anchorKind: 'chapter', anchorId: chapter.chapterId }
		if (chapter.issue && painterIssueKinds[chapter.issue.kind])
			return { role: 'painter', ...anchor }
		if (chapter.status === 'producing') {
			const step = chapter.step ?? ''
			if (step === 'review') return { role: 'reviewer', ...anchor }
			if (step === 'direct' || step === 'stage')
				return { role: 'director', ...anchor }
			if (step === 'draw') return { role: 'painter', ...anchor }
			if (step === 'write') return { role: 'writer', ...anchor }
		}
		return { role: 'producer', ...anchor }
	}
	if (snapshot.blockedChapterId)
		return {
			role: 'producer',
			anchorKind: 'chapter',
			anchorId: snapshot.blockedChapterId,
		}
	// No chapter and no blocked chapter: the work-level preparation failed,
	// which is the archivist's import preparation to fix.
	return {
		role: 'archivist',
		anchorKind: 'import',
		anchorId: snapshot.workId,
	}
}

/**
 * Notifications installed before the crew shell existed targeted routes
 * that no longer exist; a click on one of those (still open in the OS
 * notification center, or queued before an update) must land on the
 * equivalent crew surface instead of a dead route. Paths that already
 * target current routes pass through untouched.
 */
export function remapLegacyNotificationPath(path: string): string {
	const legacy = path.match(
		/^(\/work\/[^/]+)\/(confirm|production|visual)(?:[/?#]|$)/,
	)
	if (!legacy) return path
	const [, work, route] = legacy
	switch (route) {
		case 'confirm':
			return `${work}/crew?role=producer&card=confirm`
		case 'production':
			return `${work}/crew?role=producer`
		default:
			return `${work}/crew?role=painter`
	}
}
