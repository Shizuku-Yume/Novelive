import { projectFiles } from '@novelive/format/model'
import type { DraftContent } from '../contract/drafts'
import {
	anchorDisplayLabel,
	chapterDisplayLabel,
	volumeDisplayLabel,
	workAssetLabel,
} from './assets'
import type {
	AnchorKind,
	CrewRole,
	DomainProject,
	SessionRecord,
} from './project'

export function manualSessionTitle(content: DraftContent) {
	const text = content.text?.trim()
	if (!text) return content.attachmentPaths?.length ? '图片讨论' : '引用讨论'
	const first = text.split(/[。！？!?\r\n]|\.(?=\s|$)/u, 1)[0] || text
	return Array.from(first.trim().replace(/\s+/gu, ' ')).slice(0, 24).join('')
}

export function defaultSessionTitle(
	role: CrewRole,
	kind: AnchorKind,
	label = '',
): string {
	const inspection = role === 'art_supervisor'
	const art = (task: string) =>
		[task + (inspection ? '验收' : ''), label].filter(Boolean).join('：')
	switch (kind) {
		case 'work':
			return '制片主线'
		case 'import':
			return '资料员 · 原文导入与目录核对'
		case 'volume':
			return `${label} · 大纲与资料整理`
		case 'bible':
			return '设定集整理'
		case 'chapter':
			return role === 'painter' || inspection ? art('章节插画') : label
		case 'style':
			return inspection ? '主视觉与画风验收' : '主视觉与画风定调'
		case 'character':
			return art('角色立绘')
		case 'location':
			return art('场景背景')
		case 'cg':
			return art('插画')
		case 'rule_topic':
			return label || '专项讨论'
	}
}

export async function titleForAnchor(
	project: DomainProject,
	workId: string,
	role: CrewRole,
	kind: AnchorKind,
	id: string,
	topic?: string,
) {
	let label: string | undefined
	if (kind === 'volume') {
		label =
			(await project.readOptional(projectFiles.volume(id)))?.title ??
			volumeDisplayLabel(id)
	} else if (kind === 'rule_topic') {
		label = topic === id ? undefined : topic
	} else if (
		kind === 'chapter' ||
		kind === 'character' ||
		kind === 'location' ||
		kind === 'cg'
	) {
		label = await anchorDisplayLabel(project, workId, kind, id)
	}
	return defaultSessionTitle(role, kind, label)
}

// 旧会话只读索引，不逐行加载整套设定或分卷文件。拆合后的原名优先。
export function historicalSessionTitle(
	project: DomainProject,
	{ workId, role, anchorKind, anchorId }: SessionRecord,
	oldLabel?: string,
) {
	let label = oldLabel
	if (!label) {
		if (anchorKind === 'chapter')
			label = chapterDisplayLabel(project, workId, anchorId)
		if (anchorKind === 'volume') label = volumeDisplayLabel(anchorId)
		if (anchorKind === 'character' || anchorKind === 'location') {
			label = project.database
				.prepare(`SELECT json_extract(b.body, '$.name') AS name
					FROM work w JOIN bible_object b ON b.scope IN
						('', 'volumes/' || w.volume_id || '/', 'volumes/' || w.volume_id || '/works/' || w.work_id || '/')
					WHERE w.work_id=? AND b.domain=? AND b.object_id=?
					ORDER BY length(b.scope) DESC LIMIT 1`)
				.get(workId, anchorKind, anchorId)?.name as string | undefined
		}
		if (anchorKind === 'cg') label = workAssetLabel(project, workId, anchorId)
	}
	return defaultSessionTitle(role, anchorKind, label)
}
