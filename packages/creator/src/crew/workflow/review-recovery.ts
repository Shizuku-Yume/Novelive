import type { ChapterRef } from '@novelive/format/model'
import type { CrewItem } from '../../contract/items'
import type { ObjectRef } from '../../contract/refs'
import type { Route } from '../../contract/routes'
import { resumeIntent } from '../../domain/execution'
import { currentGate, gateParts } from '../../domain/gates'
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
import { reviewAssetChanged } from './review-downstream'
import { reviewScript } from './review-script'

async function reviewScriptFingerprint(
	project: DomainProject,
	chapter: ChapterRef,
) {
	return computeStepInputHash({ script: await reviewScript(project, chapter) })
}

// 只有等待下游时才计入舞台动作及其相对位置。接受后仍按文本绑定复审，
// 否则前置导演补一个 @show 就会被当作用户改了已接受的文字。
async function stagedFingerprint(project: DomainProject, chapter: ChapterRef) {
	const { scenes } = await readChapterScripts(project, chapter)
	return computeStepInputHash({
		scenes: scenes.flatMap(({ parsed }) =>
			parsed.map(({ title, source, lines }) => ({
				title,
				from: source.from,
				to: source.to,
				lines: lines.map(({ line: _line, col: _col, ...body }) => ({
					...body,
					id: undefined,
				})),
			})),
		),
	})
}

export const reviewRecoveryKind = 'review_recovery'
export const reviewRecoveryReason = '本章审稿重复要求返修，但剧本没有变化。'
export const reviewDownstreamWaitReason = '本章有待处理的舞台或画面返工。'
const reviewDownstreamWaitImpact = '请在制片会话确认返工，应用修改后继续复审。'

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
	downstreamProposalIds: string[] = [],
) {
	const { workId, chapterId } = chapter
	return withChapterWriteLock(project, workId, chapterId, async () => {
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			reviewedRevision,
		)
		const downstream = downstreamProposalIds.length > 0
		const revision = downstream
			? await stagedFingerprint(project, chapter)
			: await reviewScriptFingerprint(project, chapter)
		signal?.throwIfAborted()
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			reviewedRevision,
		)
		const itemId = `review-recovery:${chapterId}`
		const reviewer = project.store.getSession(reviewerSessionId)
		if (!reviewer)
			throw new DomainProjectError('not_found', '找不到本次复审的审稿会话。')
		project.store.updateSessionStatus(reviewerSessionId, reviewer.status, {
			progress: {
				...reviewer.progress,
				reviewDownstreamProposalIds: downstreamProposalIds,
			},
		})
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
			reason: downstream ? reviewDownstreamWaitReason : reviewRecoveryReason,
			impact: downstream
				? reviewDownstreamWaitImpact
				: '查看审稿要求，应用本章修改后再复审。',
			ownerRoute: {
				workId,
				itemId,
				chapterId,
				view: downstream ? 'review_downstream' : reviewRecoveryKind,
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
		const reviewer =
			latest.sessionId && project.store.getSession(latest.sessionId)
		if (!reviewer)
			throw new DomainProjectError('not_found', '找不到本次复审的审稿会话。')
		const ids = reviewer.progress?.reviewDownstreamProposalIds
		const downstream = Array.isArray(ids) && ids.length > 0
		const fingerprint = downstream
			? await stagedFingerprint(project, chapter)
			: await reviewScriptFingerprint(project, chapter)
		if (
			fingerprint === latest.target.revision &&
			!(downstream && reviewAssetChanged(project, chapter, ids))
		) {
			signal?.throwIfAborted()
			if (latest.status === 'in_progress')
				finishItem(project, workId, itemId, 'open')
			return false
		}
		const script = downstream
			? await reviewScriptFingerprint(project, chapter)
			: fingerprint
		signal?.throwIfAborted()
		requireReviewVersion(
			project.store.getChapter(workId, chapterId),
			chapter.revision,
		)
		project.store.runInTransaction(() => {
			resumeIntent(project, workId)
			project.store.updateSessionStatus(reviewer.sessionId, reviewer.status, {
				progress: {
					...reviewer.progress,
					reviewAcceptedRevision: chapter.revision,
					reviewAcceptedScriptHash: script,
				},
			})
			// 舞台和正式图不会改变文本输入，不能复用修改前的审稿结论。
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
	const gate = currentGate(project, workId, 'chapter_review', chapterId)
	const verdict =
		gate?.status === 'completed'
			? gateParts(project, gate).find(
					(p) =>
						p.kind === 'review_verdict' &&
						p.status === 'accepted' &&
						p.target.revision === chapter.revision,
				)
			: undefined
	if (verdict?.proposalId) {
		const p = project.store.getProposal(verdict.proposalId)
		const receipt = p?.summary.verdict as {
			reviewerSessionId: string
			writerInputHash: string
			reviewInputHash: string
		}
		return {
			adjudicated: true,
			sessionId: receipt.reviewerSessionId,
			writerInputHash: receipt.writerInputHash,
			reviewInputHash: receipt.reviewInputHash,
		}
	}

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
		return { adjudicated: false, sessionId, writerInputHash, reviewInputHash }
}
