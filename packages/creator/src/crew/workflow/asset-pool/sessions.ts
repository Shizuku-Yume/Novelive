import { anchorDisplayLabel } from '../../../domain/assets'
import type { DomainProject } from '../../../domain/project'
import { defaultSessionTitle } from '../../../domain/session-title'
import { resolveAssetAnchor } from '../../../domain/sessions'
import { readExpressionInput, toDbAssetKind } from './shared'
import type {
	AssetPoolSessionAnchor,
	AssetPoolSessions,
	AssetPoolTask,
} from './types'

function resolveAssetSessionAnchor(
	task: AssetPoolTask,
	workId: string,
): AssetPoolSessionAnchor {
	return resolveAssetAnchor(workId, { ...task, kind: toDbAssetKind(task.kind) })
}

export async function findOrCreateAssetSessions(
	project: DomainProject,
	workId: string,
	task: AssetPoolTask,
	signal?: AbortSignal,
	busyPainters?: Set<string>,
	expressionLabels?: Map<string, Promise<string>>,
): Promise<AssetPoolSessions> {
	signal?.throwIfAborted()
	const anchor = resolveAssetSessionAnchor(task, workId)
	const anchorLabel = await readExpressionInput(
		expressionLabels,
		task,
		expressionLabels && anchor.anchorKind === 'character' && task.baseAssetId
			? project.store.getAsset(workId, task.baseAssetId)
			: undefined,
		() =>
			anchorDisplayLabel(project, workId, anchor.anchorKind, anchor.anchorId),
	)
	signal?.throwIfAborted()
	// 同锚点不等于同一画面。角色轮次以会话为锁；重试优先续用这张图的原会话。
	const prior = project.database
		.prepare(
			'SELECT session_id FROM asset_attempt WHERE work_id=? AND asset_id=? ORDER BY rowid DESC LIMIT 1',
		)
		.get(workId, task.assetId)
	const painters = project.store
		.listSessions(workId, { role: 'painter', ...anchor })
		.filter(
			(session) =>
				!busyPainters?.has(session.sessionId) && session.status !== 'running',
		)
	let painterSession =
		painters.find((session) => session.sessionId === prior?.session_id) ??
		painters.sort((a, b) => b.updatedAt - a.updatedAt)[0]
	if (!painterSession) {
		painterSession = project.store.createSession({
			workId,
			role: 'painter',
			anchorKind: anchor.anchorKind,
			anchorId: anchor.anchorId,
			title: defaultSessionTitle('painter', anchor.anchorKind, anchorLabel),
			status: 'idle',
			origin: 'pipeline',
		})
	}

	const supervisorCandidates = project.store.listSessions(workId, {
		role: 'art_supervisor',
		anchorKind: anchor.anchorKind,
		anchorId: anchor.anchorId,
	})
	let supervisorSession = supervisorCandidates.find(
		(session) => session.linkedSessionId === painterSession.sessionId,
	)

	if (!supervisorSession) {
		supervisorSession = project.store.createSession({
			workId,
			role: 'art_supervisor',
			anchorKind: anchor.anchorKind,
			anchorId: anchor.anchorId,
			linkedSessionId: painterSession.sessionId,
			title: defaultSessionTitle(
				'art_supervisor',
				anchor.anchorKind,
				anchorLabel,
			),
			status: 'idle',
			origin: 'pipeline',
		})
	}

	busyPainters?.add(painterSession.sessionId)
	return {
		anchor,
		painterSession,
		supervisorSession,
	}
}
