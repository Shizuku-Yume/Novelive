import type { ChapterRef } from '@novelive/format/model'
import type { CrewItem } from '../../contract/items'
import type { ObjectRef } from '../../contract/refs'
import type { Route } from '../../contract/routes'
import { resumeIntent } from '../../domain/execution'
import { finishItem, listItems, readItem, upsertItem } from '../../domain/items'
import { adaptationChapters } from '../../domain/outline'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
	type SessionRecord,
} from '../../domain/project'
import { readChapterScripts, withChapterWriteLock } from '../../domain/script'
import { computeStepInputHash } from './fingerprints'
import { evaluateChapterPlan, isStepEnabled } from './plan'
import { reviewScript } from './review-script'

async function reviewScriptFingerprint(
	project: DomainProject,
	chapter: ChapterRef,
) {
	const [script, { scenes }] = await Promise.all([
		reviewScript(project, chapter),
		readChapterScripts(project, chapter),
	])
	return computeStepInputHash({
		script,
		// 审校也会要求修改布景、站位等舞台指令（@bg/@show）。reviewScript
		// 为了不把纯排版改动算作返修而只含文本；恢复指纹若也只看文本，
		// 只改舞台指令后的「继续复审」会把修改误判成“剧本没有变化”。
		// 采用场景原文还能保留动作与对白的相对位置：把同一个 @show 从一句
		// 前移到句后也会被识别为真实修改，而不是只看「动作清单」。
		source: scenes.map(({ sceneId, source }) => ({ sceneId, source })),
	})
}

export const reviewRecoveryKind = 'review_recovery'
export const reviewRecoveryReason = '本章审稿重复要求返修，但剧本没有变化。'
export const reviewDownstreamWaitReason =
	'审校只提出了舞台或素材等下游问题，已提交下游确认提案；本轮不交编剧改稿，请确认提案并在下游修改后继续复审。'
export const reviewDownstreamWaitImpact =
	'确认下游提案；待导演或画师按提案处理后再继续复审。'

function recoveryItem(
	project: DomainProject,
	workId: string,
	status: CrewItem['status'],
	chapterId?: string,
	taskId?: string,
) {
	return listItems(project, { workId, status, chapterId }).items.find(
		(item) =>
			item.sourceKind === reviewRecoveryKind &&
			(taskId === undefined || item.blockedIds.includes(taskId)),
	)
}

export function openReviewRecovery(
	project: DomainProject,
	workId: string,
	chapterId?: string,
) {
	return (
		recoveryItem(project, workId, 'open', chapterId) ??
		recoveryItem(project, workId, 'in_progress', chapterId)
	)
}

export function activeReviewRecovery(
	project: DomainProject,
	workId: string,
	taskId: string,
) {
	return recoveryItem(project, workId, 'in_progress', undefined, taskId)
}

// Gate approval resumes the queued production task, not the delivered attempt.
export function carryAppliedReview(
	project: DomainProject,
	workId: string,
	itemId: string,
	fromTaskId: string,
	toTaskId: string,
) {
	const item = readItem(project, workId, itemId)
	if (item.status === 'in_progress' && item.blockedIds.includes(fromTaskId))
		upsertItem(project, { ...item, blockedIds: [toTaskId] })
}

export async function recordReviewRecovery(
	project: DomainProject,
	chapter: ChapterRef,
	reviewerSessionId: string,
	reviewedRevision: number,
	taskId?: string,
	signal?: AbortSignal,
	copy?: { reason?: string; impact?: string },
) {
	const { workId, chapterId } = chapter
	return withChapterWriteLock(project, workId, chapterId, async () => {
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			reviewedRevision,
		)
		const revision = await reviewScriptFingerprint(project, chapter)
		signal?.throwIfAborted()
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			reviewedRevision,
		)
		const itemId = `review-recovery:${chapterId}`
		upsertItem(project, {
			workId,
			itemId,
			sourceKind: reviewRecoveryKind,
			sourceId: chapterId,
			status: 'open',
			priority: 2,
			createdAt: Date.now(),
			blockingScope: taskId ? 'task' : 'none',
			blockedIds: taskId ? [taskId] : [],
			target: { kind: 'chapter', id: chapterId, chapterId, revision },
			reason: copy?.reason ?? reviewRecoveryReason,
			impact: copy?.impact ?? '查看审稿要求，应用本章修改后再复审。',
			ownerRoute: {
				workId,
				itemId,
				chapterId,
				view: reviewRecoveryKind,
				role: 'reviewer',
				sessionId: reviewerSessionId,
				anchorKind: 'chapter',
				anchorId: chapterId,
				focus: { kind: 'chapter', id: chapterId, chapterId },
			},
			actions: ['resume'],
			chapterId,
			sessionId: reviewerSessionId,
		})
		finishItem(project, workId, itemId, 'open')
		return itemId
	})
}

function reviewResultRoute(item: CrewItem, chapter: ChapterRecord): Route {
	const { chapterId, revision } = chapter
	const resultRef: ObjectRef = {
		kind: 'chapter',
		id: chapterId,
		chapterId,
		revision,
	}
	return { ...item.ownerRoute, resultRef }
}

/** Accept only the applied script, not a draft or a newer number for equivalent text. */
export async function resumeAppliedReview(
	project: DomainProject,
	item: CrewItem,
	signal?: AbortSignal,
) {
	const { workId, itemId } = item
	const chapterId = item.target.id
	return withChapterWriteLock(project, workId, chapterId, async () => {
		signal?.throwIfAborted()
		const latest = readItem(project, workId, itemId)
		if (
			(latest.status !== 'open' && latest.status !== 'in_progress') ||
			!project.database
				.prepare(`SELECT 1 FROM task_execution WHERE work_id=?
					AND task_id IN (SELECT value FROM json_each(?))
					AND task_kind IN ('production','repair') AND status IN ('interrupted','queued','held')`)
				.get(workId, JSON.stringify(latest.blockedIds))
		)
			return false
		const chapter = project.store.getChapter(workId, chapterId)
		if (
			!chapter ||
			!adaptationChapters(project, workId).some(
				(row) => row.chapterId === chapterId,
			)
		)
			throw new DomainProjectError('conflict', '本章已不参与制作。')
		if (
			!isStepEnabled(
				evaluateChapterPlan(project, workId, chapter),
				'chapter_review',
			)
		)
			throw new DomainProjectError('conflict', '请先启用本章的审稿步骤。')
		const script = await reviewScriptFingerprint(project, chapter)
		signal?.throwIfAborted()
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			chapter.revision,
		)
		if (script === latest.target.revision) {
			if (latest.status === 'in_progress')
				finishItem(project, workId, itemId, 'open')
			return false
		}
		const reviewer =
			latest.sessionId && project.store.getSession(latest.sessionId)
		if (!reviewer)
			throw new DomainProjectError('not_found', '找不到本次复审的审稿会话。')
		project.store.runInTransaction(() => {
			resumeIntent(project, workId)
			project.store.updateSessionStatus(reviewer.sessionId, reviewer.status, {
				progress: {
					...reviewer.progress,
					reviewAcceptedRevision: chapter.revision,
					reviewAcceptedScriptHash: script,
				},
			})
			// 本轮只改了舞台指令时，review 的文本输入指纹不变，审校会话的
			// input_hash 仍会命中旧结论的复用；清零后才会真正重新审校。
			project.store.setSessionInputHash(reviewer.sessionId, null)
			finishItem(
				project,
				workId,
				itemId,
				'in_progress',
				reviewResultRoute(latest, chapter),
			)
		})
		return true
	})
}

export type AppliedReview = {
	itemId: string
	chapterId: string
	revision: number
	inputRevision: number
	scriptHash: string
}

export function appliedReview(
	project: DomainProject,
	item: CrewItem,
): AppliedReview {
	const revision = item.resultRoute?.resultRef?.revision
	const reviewer = item.sessionId
		? project.store.getSession(item.sessionId)
		: undefined
	const scriptHash = reviewer?.progress?.reviewAcceptedScriptHash
	if (
		typeof revision !== 'number' ||
		typeof scriptHash !== 'string' ||
		reviewer?.progress?.reviewAcceptedRevision !== revision
	)
		throw new DomainProjectError(
			'invalid_document',
			'找不到本次复审使用的剧本版本。',
		)
	return {
		itemId: item.itemId,
		chapterId: item.target.id,
		revision,
		inputRevision: revision,
		scriptHash,
	}
}

export function pendingAppliedReview(
	project: DomainProject,
	workId: string,
	review: AppliedReview,
) {
	const item = readItem(project, workId, review.itemId)
	return (
		item.status === 'in_progress' &&
		item.resultRoute?.resultRef?.revision === review.revision
	)
}

// Staging can advance the revision without changing what the author accepted.
export async function bindAppliedReview(
	project: DomainProject,
	chapter: ChapterRef,
	review: AppliedReview,
	signal?: AbortSignal,
): Promise<AppliedReview> {
	const { workId, chapterId } = chapter
	return withChapterWriteLock(project, workId, chapterId, async () => {
		signal?.throwIfAborted()
		const current = project.store.getChapter(workId, chapterId)
		if (!current)
			throw new DomainProjectError('not_found', '找不到本次复审的章节。')
		if (current.revision === review.revision) return review
		const scriptHash = await reviewScriptFingerprint(project, current)
		signal?.throwIfAborted()
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			current.revision,
		)
		if (scriptHash !== review.scriptHash)
			requireReviewVersion(current, review.revision)
		return { ...review, inputRevision: current.revision }
	})
}

export function requireReviewVersion(
	chapter: ChapterRecord | undefined,
	revision: number,
) {
	if (chapter?.revision !== revision)
		throw new DomainProjectError(
			'conflict',
			'本章剧本已变化，请核对现稿后再继续复审。',
		)
	return chapter
}

export function completeAppliedReview(
	project: DomainProject,
	review: AppliedReview,
	chapter: ChapterRecord,
	reviewer: SessionRecord,
	hashes: { writerInputHash: string; reviewInputHash: string },
) {
	const item = readItem(project, chapter.workId, review.itemId)
	if (
		item.status !== 'in_progress' ||
		item.resultRoute?.resultRef?.revision !== review.revision
	)
		throw new DomainProjectError('conflict', '本次复审已被其他操作结束。')
	project.store.runInTransaction(() => {
		finishItem(
			project,
			chapter.workId,
			item.itemId,
			'resolved',
			reviewResultRoute(item, chapter),
		)
		project.store.updateSessionStatus(reviewer.sessionId, reviewer.status, {
			progress: {
				...reviewer.progress,
				reviewedRecoveryRevision: chapter.revision,
				reviewedWriterInputHash: hashes.writerInputHash,
				reviewedReviewInputHash: hashes.reviewInputHash,
			},
		})
	})
}

// A signed recovered review is independent of the next turn in the same session.
export function completedReview(
	project: DomainProject,
	chapter: ChapterRecord,
) {
	const { workId, chapterId } = chapter
	const item = recoveryItem(project, workId, 'resolved', chapterId)
	if (!item?.sessionId) return
	const { sessionId } = item
	const reviewer = project.store.getSession(sessionId)
	const progress = reviewer?.progress
	const writerInputHash = progress?.reviewedWriterInputHash
	const reviewInputHash = progress?.reviewedReviewInputHash
	if (
		progress?.reviewedRecoveryRevision ===
			item.resultRoute?.resultRef?.revision &&
		typeof writerInputHash === 'string' &&
		typeof reviewInputHash === 'string'
	)
		return { sessionId, writerInputHash, reviewInputHash }
}
