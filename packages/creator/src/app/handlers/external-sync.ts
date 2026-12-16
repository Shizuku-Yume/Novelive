import { randomUUID } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import {
	persistUiCard,
	sanitizeCardText,
	type UiCard,
} from '../../agent-runtime'
import { findOrCreateAnchoredSession, getRoleDefinition } from '../../crew'
import {
	anchorDisplayLabel,
	chapterDisplayLabel,
	type DomainProject,
	DomainProjectError,
	detectActiveDownstream,
} from '../../domain'
import { publishChapter } from '../../domain/publication'
import { refreshAssetPublications } from './assets'
import { collectChapterRelatedAssetIds, defaultSessionTitle } from './dto'
import type { CrewHandlerContext } from './types'

export async function recordManualChapterSave(
	ctx: CrewHandlerContext,
	input: {
		workId: string
		chapterId: string
		reason: 'edit' | 'rewrite'
		sceneId?: string
		summaryText?: string
	},
): Promise<{
	chapterRevision?: number
	publicationId?: string
	syncEntryIds: string[]
	conflictProposalId?: string
}> {
	if (ctx.isClosed()) {
		return { syncEntryIds: [] }
	}
	const dir = await ctx.deps.resolveProjectDir(input.workId)
	if (!dir) {
		return { syncEntryIds: [] }
	}
	let project: DomainProject
	try {
		project = await ctx.openProjectForWork(input.workId)
	} catch (error) {
		if (
			error instanceof DomainProjectError &&
			(error.code === 'unsupported_database' || error.code === 'not_found')
		) {
			return { syncEntryIds: [] }
		}
		throw error
	}

	let work = project.store.getWork(input.workId)
	if (!work) {
		const series = await project.readOptional(projectFiles.series)
		for (const volumeId of series?.volumeIds ?? []) {
			const volume = await project.readOptional(projectFiles.volume(volumeId))
			if (!volume?.workIds.includes(input.workId)) continue
			const workDoc = await project.readOptional(
				projectFiles.work(volumeId, input.workId),
			)
			if (workDoc) {
				work = project.store.upsertWork({
					workId: input.workId,
					volumeId,
					title: workDoc.title,
					status: 'idle',
				})
			}
			break
		}
	}
	if (!work) {
		return { syncEntryIds: [] }
	}

	if (!project.store.getChapter(input.workId, input.chapterId)) {
		const workDoc = await project.readOptional(
			projectFiles.work(work.volumeId, input.workId),
		)
		const chapterDoc = await project.readOptional(
			projectFiles.chapter({
				workId: input.workId,
				volumeId: work.volumeId,
				chapterId: input.chapterId,
			}),
		)
		const seq = (workDoc?.chapterIds.indexOf(input.chapterId) ?? -1) + 1
		project.store.upsertChapter({
			workId: input.workId,
			chapterId: input.chapterId,
			volumeId: work.volumeId,
			title:
				chapterDoc?.title ??
				chapterDisplayLabel(project, input.workId, input.chapterId),
			seq: seq > 0 ? seq : 1,
			status: chapterDoc?.published ? 'published' : 'pending',
			published: Boolean(chapterDoc?.published),
			revision: 1,
		})
	}

	const chapter = project.store.getChapter(input.workId, input.chapterId)
	const chapterRevision = chapter?.revision ?? 1
	const replacement = chapter
		? await publishChapter(project, chapter, 'text', chapterRevision)
		: undefined
	const publicationId = replacement?.changed
		? (replacement.publication.publicationId ?? undefined)
		: undefined
	if (publicationId)
		ctx
			.ensureScheduler(input.workId, project)
			.reviewPublication(input.workId, input.chapterId)
	const chapterLabel = chapter
		? chapter.seq > 0
			? `第 ${chapter.seq} 章「${chapter.title}」`
			: chapter.title
		: chapterDisplayLabel(project, input.workId, input.chapterId)

	const writerSession = findOrCreateAnchoredSession(project, {
		workId: input.workId,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: input.chapterId,
		origin: 'pipeline',
		title: defaultSessionTitle(
			'writer',
			'chapter',
			await anchorDisplayLabel(
				project,
				input.workId,
				'chapter',
				input.chapterId,
			),
		),
	})
	const producerSession = findOrCreateAnchoredSession(project, {
		workId: input.workId,
		role: 'producer',
		anchorKind: 'work',
		anchorId: input.workId,
		origin: 'user',
		title: defaultSessionTitle('producer', 'work', ''),
	})

	const reasonLabels: Record<'edit' | 'rewrite', string> = {
		edit: '手动编辑剧本',
		rewrite: '应用局部改写',
	}
	const summaryText =
		input.summaryText ??
		`${chapterLabel}（第 ${chapterRevision} 版）：${reasonLabels[input.reason]}`

	const syncEntries = project.store.emitSyncEntry({
		workId: input.workId,
		targetRole: 'writer',
		anchorKind: 'chapter',
		anchorId: input.chapterId,
		actor: 'user',
		focus: {
			kind: 'chapter',
			id: input.chapterId,
			label: chapterLabel,
			chapterId: input.chapterId,
			...(input.sceneId ? { sceneId: input.sceneId } : {}),
		},
		summary: {
			kind: 'editor_manual_save',
			title: '编辑器手动保存',
			summary: summaryText,
			chapterId: input.chapterId,
			...(input.sceneId ? { sceneId: input.sceneId } : {}),
			reason: input.reason,
			revision: chapterRevision,
			message: summaryText,
		},
		alsoNotifyProducer: true,
	})

	const runtime = ctx.getRoleRuntime(input.workId, project)
	const relatedAssetIds = collectChapterRelatedAssetIds(
		project,
		input.workId,
		input.chapterId,
	)
	const downstreamConflict = detectActiveDownstream(
		project,
		input.workId,
		input.chapterId,
		{ relatedAssetIds },
	)

	if (downstreamConflict.requiresProducerDecision) {
		const roleNames = Array.from(
			new Set(
				downstreamConflict.activeSessions.map(
					(s) => getRoleDefinition(s.role).title,
				),
			),
		).join('、')
		const proposalId = randomUUID()
		const card: UiCard = {
			cardId: proposalId,
			kind: 'proposal',
			status: 'pending_confirm',
			title: '章节剧本已手动修改，是否按新版重做下游任务',
			summary: sanitizeCardText(
				`${chapterLabel}（第 ${chapterRevision} 版）已保存，当前仍有${roleNames}在基于旧版剧本执行。`,
			),
			fields: [
				{ label: '目标章节', value: sanitizeCardText(chapterLabel) },
				{ label: '新版本号', value: `第 ${chapterRevision} 版` },
				{ label: '运行中下游', value: sanitizeCardText(roleNames) },
			],
			actions: [
				{
					id: 'approve',
					label: '中止旧出图按新版重来',
					kind: 'primary',
					actionType: 'approve_proposal',
					payload: { proposalId },
				},
				{
					id: 'reject',
					label: '先让当前批次跑完',
					kind: 'secondary',
					actionType: 'reject_proposal',
					payload: { proposalId },
				},
			],
		}
		const cardEntry = persistUiCard(project, producerSession.sessionId, card, {
			actor: 'system',
			focus: {
				kind: 'chapter',
				id: input.chapterId,
				label: chapterLabel,
				chapterId: input.chapterId,
			},
		})
		project.store.createProposal({
			proposalId,
			workId: input.workId,
			sessionId: producerSession.sessionId,
			entryId: cardEntry.entryId,
			actionKind: 'downstream_chapter_rework',
			status: 'pending',
			targetKind: 'chapter',
			targetId: input.chapterId,
			targetRevision: chapterRevision,
			summary: {
				title: card.title,
				summary: card.summary,
				fields: card.fields,
				payload: {
					chapterId: input.chapterId,
					chapterRevision,
					activeSessionIds: downstreamConflict.activeSessions.map(
						(s) => s.sessionId,
					),
				},
			},
		})
		if (producerSession.status === 'idle') {
			project.store.updateSessionStatus(
				producerSession.sessionId,
				'waiting_confirm',
			)
		}
		if (ctx.subscribedSessions.has(producerSession.sessionId)) {
			ctx.streamBus.publishSessionDelta({
				sessionId: producerSession.sessionId,
				workId: input.workId,
				role: 'producer',
				status: 'waiting_confirm',
				entrySeq: cardEntry.seq,
				done: true,
				updatedAt: Date.now(),
			})
			ctx.streamBus.flushNow()
		}
		runtime.publishWorkRoleSummary(input.workId)
		ctx.publishAlert(input.workId, {
			kind: 'confirm',
			title: card.title,
			cardId: card.cardId,
			proposalId,
			chapterId: input.chapterId,
			summary: card.summary,
		})
		return {
			chapterRevision,
			publicationId,
			syncEntryIds: syncEntries.map((e) => e.entryId),
			conflictProposalId: proposalId,
		}
	}

	const producerSyncEntry = syncEntries.find(
		(e) => e.sessionId === producerSession.sessionId,
	)
	const writerSyncEntry = syncEntries.find(
		(e) => e.sessionId === writerSession.sessionId,
	)
	if (ctx.subscribedSessions.has(producerSession.sessionId)) {
		ctx.streamBus.publishSessionDelta({
			sessionId: producerSession.sessionId,
			workId: input.workId,
			role: 'producer',
			...(producerSyncEntry ? { entrySeq: producerSyncEntry.seq } : {}),
			done: true,
			updatedAt: Date.now(),
		})
		ctx.streamBus.flushNow()
	}
	if (ctx.subscribedSessions.has(writerSession.sessionId)) {
		ctx.streamBus.publishSessionDelta({
			sessionId: writerSession.sessionId,
			workId: input.workId,
			role: 'writer',
			...(writerSyncEntry ? { entrySeq: writerSyncEntry.seq } : {}),
			done: true,
			updatedAt: Date.now(),
		})
		ctx.streamBus.flushNow()
	}
	runtime.publishWorkRoleSummary(input.workId)
	return {
		chapterRevision,
		publicationId,
		syncEntryIds: syncEntries.map((e) => e.entryId),
	}
}

export async function recordExternalAssetReplaced(
	ctx: CrewHandlerContext,
	workId: string,
	assetId: string,
): Promise<{ revision?: number; cachePath?: string }> {
	if (ctx.isClosed()) {
		return {}
	}
	const dir = await ctx.deps.resolveProjectDir(workId)
	if (!dir) {
		return {}
	}
	let project: DomainProject
	try {
		project = await ctx.openProjectForWork(workId)
	} catch (error) {
		if (
			error instanceof DomainProjectError &&
			(error.code === 'unsupported_database' || error.code === 'not_found')
		) {
			return {}
		}
		throw error
	}
	// The formal write has already advanced the revision. This hook only publishes it.
	const asset = project.store.getAsset(workId, assetId)
	if (!asset) throw new DomainProjectError('not_found', '找不到已提交的素材。')
	if (!asset.currentContent)
		throw new DomainProjectError('invalid_document', '素材没有可用的正式内容。')
	const { affectedChapterIds: chapterIds } = await refreshAssetPublications(
		ctx,
		project,
		workId,
		assetId,
	)
	const revision = asset.revision
	const cachePath = await ctx.copyProjectImageToCache(project, asset.filePath)
	ctx.publishWorkEvent(workId, {
		type: 'asset.changed',
		payload: {
			workId,
			assetId,
			revision,
			kind: asset.kind,
			reason: 'adopted',
			activeRef: asset.currentContent,
			chapterIds,
			...(cachePath ? { cachePath } : {}),
		},
	})
	return { revision, ...(cachePath ? { cachePath } : {}) }
}
