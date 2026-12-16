import {
	type AssetKind,
	type DomainProject,
	DomainProjectError,
} from '../project'
import { primaryStyle } from './style'
export function activeAssetPath(
	volumeId: string,
	workId: string,
	assetId: string,
): string {
	return `volumes/${volumeId}/works/${workId}/assets/${assetId}.webp`
}

export interface PendingTarget {
	kind: AssetKind
	anchorId: string
}
// 没有候选和资产行时，只能从已验证的专业会话取归属，不从文件名或最近一次失败猜测。
export function inspectionTarget(
	project: DomainProject,
	workId: string,
	sessionId: string,
) {
	const session = project.store.getSession(sessionId)
	if (
		!session ||
		session.workId !== workId ||
		!['art_supervisor', 'painter'].includes(session.role)
	)
		throw new DomainProjectError('conflict', '新画面缺少有效的美术会话。')
	const { anchorKind, anchorId } = session
	const kind = anchorKind === 'chapter' ? 'cg' : anchorKind
	if (
		kind !== 'cg' &&
		kind !== 'character' &&
		kind !== 'location' &&
		kind !== 'style'
	)
		throw new DomainProjectError('conflict', '请先指定新画面的归属。')
	const target: PendingTarget = { kind, anchorId }
	const chapter =
		kind === 'cg'
			? project.database
					.prepare(
						'SELECT revision,publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
					)
					.get(workId, anchorId)
			: undefined
	if (kind === 'cg' && !chapter)
		throw new DomainProjectError('conflict', '新画面对应的章节不存在。')
	return {
		target,
		usage: kind,
		styleRef:
			kind === 'style'
				? undefined
				: (primaryStyle(project, workId)?.currentContent ?? undefined),
		...(chapter
			? {
					chapterId: anchorId,
					inputChapterRevision: Number(chapter.revision),
					publicationId: chapter.publication_id
						? String(chapter.publication_id)
						: undefined,
				}
			: {}),
	}
}
