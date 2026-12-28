import type {
	AnchorKindDto,
	CommandOutput,
	CrewItem,
	CrewRoleDto,
	DraftContent,
	SessionSummaryDto,
	SourceCitation,
} from '@novelive/creator/contract'
import { type ComponentType, createContext, useContext } from 'react'
import { call } from './api'
export type Target = Pick<
	DraftContent,
	| 'focus'
	| 'page'
	| 'decisionRef'
	| 'citations'
	| 'replyToEntryId'
	| 'authority'
> & {
	workId: string
	role: CrewRoleDto
	sessionId?: string
	focusInput?: boolean
	anchorKind?: AnchorKindDto
	anchorId?: string
	settings?: boolean
	proposalId?: string
	batchId?: string
	item?: CrewItem
	/** 创作者从预览主动带来的帧；仅加入待发送草稿。 */
	stageFrame?: string
	playback?: { image?: string; speaker?: string; line?: string }
}
export type SessionLink = ComponentType<{
	workId: string
	citation: SourceCitation
	label: string
	excerpt?: string
}>
type Host = {
	SourceLink: SessionLink
	active?: Target
	open: (target: Target) => void
	closeWork: (id: string) => void
}
export const Context = createContext<Host | null>(null)
export function useSessions() {
	const host = useContext(Context)
	if (!host) throw new Error('SessionsProvider')
	return host
}
type Origin = Partial<
	Pick<SessionSummaryDto, 'anchorKind' | 'anchorId' | 'scopeRefs'>
>
export async function locate(target: Target, origin?: Origin) {
	const { workId, role, focus, page, decisionRef } = target
	if (target.sessionId) return target.sessionId
	let { anchorKind, anchorId } = target
	if (role === 'producer') {
		anchorKind = 'work'
		anchorId = workId
	} else if (!anchorId) {
		// 换收件人只看已冻结的消息定位和原会话，不从当前页面猜对象。
		const subject = focus ?? decisionRef?.target
		const kind = subject?.kind ?? page?.anchorKind ?? origin?.anchorKind
		const id = subject?.id ?? page?.anchorId ?? origin?.anchorId
		const chapterId =
			subject?.chapterId ?? (kind === 'chapter' ? id : page?.chapterId)
		if (!subject && !page?.anchorId && !chapterId && !origin?.anchorId) {
			const recent = await call('session.list', { workId, role, limit: 1 })
			if (recent.sessions[0]) return recent.sessions[0].sessionId
		}
		if (origin?.anchorKind === 'rule_topic') {
			anchorKind = 'rule_topic'
			anchorId = origin.anchorId
		} else if (role === 'archivist') {
			if (kind === 'volume' || kind === 'import') {
				anchorKind = kind
				anchorId = id
			} else if (
				page?.view === 'bible' ||
				(kind &&
					[
						'bible',
						'character',
						'location',
						'glossary',
						'relation',
						'timeline',
						'foreshadowing',
						'style',
					].includes(kind))
			) {
				anchorKind = 'bible'
				anchorId = workId
			} else if (chapterId && page?.view !== 'source' && kind !== 'paragraph') {
				anchorKind = 'volume'
				anchorId = (await call('crew.overview', { workId })).volumeId
			} else {
				const { items } = await call('bibleAssets.sourcePage', {
					workId,
					limit: 1,
				})
				anchorKind = 'import'
				anchorId = items[0]?.anchor.importId
			}
		} else if (role === 'painter' || role === 'art_supervisor') {
			if (kind === 'character' || kind === 'location') {
				anchorKind = kind
				anchorId = id
			} else if (kind === 'cg' || kind === 'asset' || subject?.assetId) {
				// 资产归属由 creator 按真实资产解析，不能从名字或当前说话人推断。
				anchorKind = 'cg'
				anchorId = subject?.assetId ?? id
			} else if (chapterId && kind !== 'style') {
				anchorKind = 'chapter'
				anchorId = chapterId
			} else {
				anchorKind = 'style'
				anchorId = workId
			}
		} else {
			anchorKind = 'chapter'
			anchorId = chapterId
			if (!anchorId && !subject) {
				const series = await call('crew.series', { workId })
				anchorId = series.volumes
					.flatMap((volume) => volume.works)
					.find((work) => work.workId === workId)
					?.chapters.find((ch) => ch.participatesInAdaptation)?.chapterId
			}
		}
	}
	if (!anchorKind || !anchorId) throw new Error('Missing session anchor')
	const { session } = await call('session.open', {
		workId,
		role,
		anchorKind,
		anchorId,
		scopeRefs: anchorKind === 'rule_topic' ? origin?.scopeRefs : undefined,
		focus: focus ?? undefined,
		origin: 'user',
	})
	return session.sessionId
}
type Receipt = CommandOutput<'crew.decision'>
export type Decisions = {
	items: CrewItem[]
	receipts: Map<string, Receipt>
	batches: Map<string, string>
}
