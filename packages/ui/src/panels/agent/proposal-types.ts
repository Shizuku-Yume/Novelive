import type { ChatJob, CommandOutput } from '@novelive/creator/contract'
import type { AssetLabelInfo } from '../../format/asset'
import type { Part } from './session'
import type { ToolDisplayContext } from './tool-display'

export type ProposalPart = Extract<Part, { type: 'proposal' }>
export type Proposal = ProposalPart['proposal']
export type Resolved = CommandOutput<'proposal.resolve'>
export type Activity = 'streaming' | 'stopped' | 'idle'

export interface ProposalActions {
	chapterTitles: Record<string, string>
	/**
	 * 章节次序，用于序号兜底（可选）。两种形状都接受：
	 * 按书籍次序排列的章节 id 数组，或 chapterId → 1 起序号。
	 */
	chapterOrder?: readonly string[] | Readonly<Record<string, number>>
	/** volumeId → 卷标题（可选） */
	volumeTitles?: Readonly<Record<string, string>>
	/** 设定集条目 id → 展示名（可选） */
	entryNames?: Readonly<Record<string, string>>
	/** 素材标签查找表，见 format/asset.ts（可选） */
	assetInfo?: AssetLabelInfo
	/** 会话内工作流任务状态（proposalId 键）；确认卡据此渲染进行中/完成/失败与停止。 */
	jobs?: Readonly<Record<string, ChatJob>>
	/**
	 * 制作快照里的章节状态查找，用于 redoChapter 卡的实时进度（可选）。
	 * 查找经 ref 读最新快照：actions 引用在所有快照间保持稳定，
	 * 卡片是否重渲由调用方传的 productionTick 决定（见 MessageView）。
	 */
	productionChapter?(
		chapterId: string,
	): CommandOutput<'production.get'>['chapters'][number] | undefined
	/** 中止工作流观察（chat.abortJob）：停止注入与跟踪，制作侧排队任务需在制作页停止。 */
	abortJob?(proposalId: string): Promise<void>
	/** 制作页同款停止（production.stop）：redoChapter 类任务的制作侧中止。 */
	stopProduction?(): Promise<void>
	resolve(
		proposal: Proposal,
		decision: { kind: 'approve' } | { kind: 'reject'; reason?: string },
	): Promise<Resolved>
}

/** chapterId → 1 起序号的查找；缺次序信息时序号为空 */
export function chapterOrdinalLookup(
	order: ProposalActions['chapterOrder'],
	chapterId: string,
): number | undefined {
	if (!order) return undefined
	if (Array.isArray(order)) {
		const index = (order as readonly string[]).indexOf(chapterId)
		return index >= 0 ? index + 1 : undefined
	}
	const ordinal = (order as Readonly<Record<string, number>>)[chapterId]
	return typeof ordinal === 'number' && ordinal >= 1 ? ordinal : undefined
}

export function chapterOrderArray(
	order: ProposalActions['chapterOrder'],
): readonly string[] | undefined {
	if (!order) return undefined
	if (Array.isArray(order)) return order as readonly string[]
	return Object.entries(order as Readonly<Record<string, number>>)
		.sort(([, a], [, b]) => a - b)
		.map(([chapterId]) => chapterId)
}

/**
 * 章节行的单调版本号：制作快照经 reconcileDeep 合并后，未变的行引用
 * 不变、变化的行必是新对象——按对象引用发版本号，版本号变化 ⟺ 该章节
 * 行内容真的变了。同一引用永远拿到同一个号（严格单调、无碰撞回落）。
 */
const chapterVersions = new WeakMap<object, number>()
let chapterVersionCounter = 0

/**
 * 某章节在制作快照里的当前版本号：查不到行（快照未到/章节不在队列）
 * 时为 0——快照到达后第一次出现的行必然拿到 ≥1 的号，redoChapter 卡
 * 不会因「快照尚未到达」而错过第一次进度渲染。
 */
export function chapterRevisionOf(
	snapshot: CommandOutput<'production.get'> | undefined,
	chapterId: string,
): number {
	const chapter = snapshot?.chapters.find(
		(candidate) => candidate.chapterId === chapterId,
	)
	if (!chapter) return 0
	let version = chapterVersions.get(chapter)
	if (version === undefined) {
		version = ++chapterVersionCounter
		chapterVersions.set(chapter, version)
	}
	return version
}

/**
 * 一条消息行依赖的制作章节版本号：只对「有 pending 重做任务」的
 * redoChapter 提议取章节版本——那一章推进时只有依赖它的行重渲，
 * 其余行恒为 0，制作推进完全不惊动它们。
 */
export function productionTickOf(
	parts: Part[],
	jobs: Readonly<Record<string, ChatJob>>,
	production: CommandOutput<'production.get'> | undefined,
): number {
	let tick = 0
	for (const part of parts) {
		if (part.type !== 'proposal') continue
		if (jobs[part.proposal.id]?.status !== 'pending') continue
		if (part.proposal.payload.kind !== 'redoChapter') continue
		tick = Math.max(
			tick,
			chapterRevisionOf(production, part.proposal.payload.chapterId),
		)
	}
	return tick
}

export function toolContext(actions: ProposalActions): ToolDisplayContext {
	return {
		chapterTitles: actions.chapterTitles,
		chapterOrder: chapterOrderArray(actions.chapterOrder),
		volumeTitles: actions.volumeTitles,
		entryNames: actions.entryNames,
		assetInfo: actions.assetInfo,
	}
}
