import { projectFiles } from '@novelive/format/model'
import type { DraftContent } from '../../contract'
import {
	type DomainProject,
	DomainProjectError,
	type SessionRecord,
} from '../../domain/project'
import { readSceneScript } from '../../domain/script'
import type { TurnAuthority } from '../../domain/sessions'

function invalidSelection(): never {
	throw new DomainProjectError(
		'conflict',
		'请在当前剧本的同一场里重新选择完整的句子。',
	)
}

export async function requestedAuthority(
	project: DomainProject,
	session: SessionRecord,
	content: DraftContent,
	entryId: string,
): Promise<TurnAuthority | undefined> {
	const { authority, citations } = content
	if (!authority) return
	if (authority !== 'selected_lines') return { authority }
	if (session.role !== 'producer' && session.role !== 'writer')
		throw new DomainProjectError(
			'invalid_document',
			'只改选段需要交给编剧或制片人。',
		)
	const first = citations?.[0]
	if (!citations || !first || !('target' in first)) invalidSelection()
	const { chapterId, sceneId, revision } = first.target
	if (
		!chapterId ||
		!sceneId ||
		typeof revision !== 'number' ||
		(session.anchorKind === 'chapter' && chapterId !== session.anchorId)
	)
		invalidSelection()
	const { workId } = session
	const chapter = project.store.getChapter(workId, chapterId)
	if (!chapter || chapter.revision !== revision) invalidSelection()
	const ref = { workId, chapterId, volumeId: chapter.volumeId }
	const document = await project.readOptional(projectFiles.chapter(ref))
	if (!document?.sceneIds.includes(sceneId)) invalidSelection()
	const { scenes } = await readSceneScript(project, ref, sceneId)
	if (scenes.length !== 1) invalidSelection()
	const texts = new Map<string, string>()
	for (const line of scenes[0].lines) {
		if (line.type !== 'text' || !line.id) continue
		if (texts.has(line.id)) invalidSelection()
		texts.set(
			line.id,
			line.content
				.map((part) => (part.type === 'text' ? part.text : ''))
				.join(''),
		)
	}
	const ids = new Set<string>()
	for (const citation of citations) {
		if (!('target' in citation)) invalidSelection()
		const { target, excerpt, startOffset, endOffset } = citation
		if (
			target.kind !== 'sentence' ||
			target.chapterId !== chapterId ||
			target.sceneId !== sceneId ||
			target.revision !== revision ||
			(target.volumeId !== undefined && target.volumeId !== chapter.volumeId) ||
			startOffset !== 0 ||
			endOffset !== excerpt.length ||
			texts.get(target.id) !== excerpt
		)
			invalidSelection()
		ids.add(target.id)
	}
	return { authority, entryId, chapterId, sceneId, revision, lineIds: [...ids] }
}

/** 在提交消息时再核对一次，不能让并发的两次插话覆盖彼此的限制。 */
export function checkNarrowing(
	project: DomainProject,
	workId: string,
	prior: TurnAuthority | undefined,
	next: TurnAuthority | undefined,
) {
	if (!next) return
	if (
		next.authority === 'selected_lines' &&
		project.store.getChapter(workId, next.chapterId)?.revision !== next.revision
	)
		invalidSelection()
	if (
		!prior ||
		prior.authority === 'no_images' ||
		next.authority === 'read_only'
	)
		return
	if (
		prior.authority === 'selected_lines' &&
		next.authority === 'selected_lines' &&
		prior.chapterId === next.chapterId &&
		prior.sceneId === next.sceneId &&
		prior.revision === next.revision &&
		next.lineIds.every((id) => prior.lineIds.includes(id))
	)
		return
	throw new DomainProjectError(
		'conflict',
		'插话只能缩小本轮允许的范围。请等本轮结束后另发委托。',
	)
}
