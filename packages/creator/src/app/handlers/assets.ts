import { randomUUID } from 'node:crypto'
import type { FailureBinding, Publication } from '../../contract'
import {
	createContentPolicyProposal,
	extractTextFromAssistantMessage,
	generatePlaceholderWebp,
	toPlaceholderKind,
} from '../../crew'
import {
	adoptFormalAssetCandidate,
	assetCardLabel,
	claimFailure,
	type DomainProject,
	DomainProjectError,
	failureTarget,
	getAssetCandidate,
	getAttempt,
	replaceAssetWithLocalUpload,
	retryDemand,
	selectedResolution,
	validateFailure,
	writeAssetPlaceholder,
} from '../../domain'
import { requestTask } from '../../domain/execution'
import { readItem } from '../../domain/items'
import { publishChapter, referencedChapters } from '../../domain/publication'
import { toCrewQueueSnapshotDto } from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export async function refreshAssetPublications(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	assetId: string,
) {
	const affectedChapterIds = referencedChapters(
		project.database,
		workId,
		assetId,
	)
	const publications: Publication[] = []
	for (const chapterId of affectedChapterIds) {
		const chapter = project.store.getChapter(workId, chapterId)
		if (!chapter)
			throw new DomainProjectError('conflict', '更新发布期间章节已移除。')
		const { publication, changed } = await publishChapter(
			project,
			chapter,
			'asset',
			chapter.revision,
		)
		publications.push(publication)
		if (changed)
			ctx.ensureScheduler(workId, project).reviewPublication(workId, chapterId)
		if (changed)
			ctx.publishWorkEvent(workId, {
				type: 'chapter.changed',
				payload: {
					workId,
					chapterId,
					revision: String(chapter.revision),
					chapterRevision: chapter.revision,
					publicationId: publication.publicationId,
					reason: 'republish',
				},
			})
	}
	return {
		affectedChapterIds,
		publications,
		publication: publications[0] ?? null,
		missingRefs: [...new Set(publications.flatMap((p) => p.missingRefs))],
	}
}
async function finishPlaceholderPublication(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	assetId: string,
	failedAttemptId: string,
	expectedRevision: number,
) {
	const result = await refreshAssetPublications(ctx, project, workId, assetId)
	project.database
		.prepare(`UPDATE asset_resolution SET result_ref=? WHERE work_id=? AND failed_attempt_id=?
			AND json_extract(result_ref,'$.publicationPending')=1`)
		.run(
			JSON.stringify({ ...result, expectedRevision }),
			workId,
			failedAttemptId,
		)
	return result
}

async function resumePlaceholderPublication(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	assetId: string,
	failedAttemptId: string,
) {
	const row = project.database
		.prepare(`SELECT json_extract(result_ref,'$.expectedRevision') AS revision
			FROM asset_resolution WHERE work_id=? AND failed_attempt_id=?
			AND choice='placeholder' AND json_extract(result_ref,'$.publicationPending')=1`)
		.get(workId, failedAttemptId)
	if (row)
		await finishPlaceholderPublication(
			ctx,
			project,
			workId,
			assetId,
			failedAttemptId,
			Number(row.revision),
		)
}

export async function recoverPlaceholderPublications(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	const rows = project.database
		.prepare(`SELECT r.failed_attempt_id,a.asset_id FROM asset_resolution r
			JOIN asset_attempt a ON a.work_id=r.work_id AND a.attempt_id=r.failed_attempt_id
			WHERE r.work_id=? AND r.choice='placeholder'
			AND json_extract(r.result_ref,'$.publicationPending')=1 ORDER BY r.rowid`)
		.all(workId)
	for (const row of rows) {
		const id = String(row.failed_attempt_id)
		await project.locks.withLock(`failure:${workId}:${id}`, () =>
			resumePlaceholderPublication(
				ctx,
				project,
				workId,
				String(row.asset_id),
				id,
			),
		)
	}
}
export function receipt(
	project: DomainProject,
	input: FailureBinding,
	resolution = selectedResolution(project, input),
) {
	if (!resolution)
		throw new DomainProjectError('not_found', '找不到这张图的处理回执。')
	const attempt = getAttempt(project, input.workId, resolution.attemptId)
	return {
		...resolution,
		taskId: attempt.taskId,
		status: attempt.status,
		itemId: input.itemId,
		assetId: input.assetId,
		failedAttemptId: input.failedAttemptId,
	}
}
async function local(
	ctx: CrewHandlerContext,
	input: FailureBinding,
	action:
		| { choice: 'placeholder' | 'skip' }
		| { choice: 'upload'; dataBase64: string; note?: string }
		| { choice: 'candidate'; candidateId: string; groupId: string },
	signal: AbortSignal,
) {
	const { choice } = action
	const project = await ctx.openProjectForWork(input.workId)
	const { workId, itemId, assetId, expectedRevision } = input
	const scheduler = ctx.ensureScheduler(workId, project)
	return project.locks.withLock(
		`failure:${workId}:${input.failedAttemptId}`,
		async () => {
			const selected = selectedResolution(project, input)
			if (selected) {
				if (selected.choice === 'placeholder')
					await resumePlaceholderPublication(
						ctx,
						project,
						workId,
						assetId,
						input.failedAttemptId,
					)
				const stored = project.database
					.prepare(
						'SELECT result_ref FROM asset_resolution WHERE failed_attempt_id=?',
					)
					.get(input.failedAttemptId)?.result_ref
				const result = stored ? JSON.parse(String(stored)) : undefined
				return {
					receipt: receipt(
						project,
						input,
						selected.choice === 'placeholder' ? undefined : selected,
					),
					affectedChapterIds: result?.affectedChapterIds ?? [],
					publication: result?.publication ?? null,
					publications: result?.publications ?? [],
					missingRefs: result?.missingRefs ?? [],
				}
			}
			const a = validateFailure(project, input)
			const asset = failureTarget(project, a)
			const work = project.store.getWork(workId)
			if (!work)
				throw new DomainProjectError('not_found', '找不到待处理的作品。')
			const db = project.database
			if (choice === 'skip') {
				project.store.runInTransaction(() => {
					claimFailure(project, input, choice)
					db.prepare(
						"UPDATE asset_attempt SET status='skipped',updated_at=? WHERE attempt_id=?",
					).run(Date.now(), a.attemptId)
					db.prepare(
						`UPDATE crew_item SET status='resolved',blocking_scope='none',blocked_ids='[]' WHERE work_id=? AND item_id=?`,
					).run(workId, itemId)
				})
			} else if (choice === 'candidate' || choice === 'upload') {
				const target = {
					workId,
					assetId,
					volumeId: work.volumeId,
					targetRevision: expectedRevision,
					actor: 'user',
					signal,
					beforeRecord() {
						claimFailure(project, input, choice)
					},
					onRecord() {
						db.prepare(
							"UPDATE asset_attempt SET status='adopted',output_ref=(SELECT current_content_json FROM asset WHERE work_id=? AND asset_id=?),updated_at=? WHERE attempt_id=?",
						).run(workId, assetId, Date.now(), a.attemptId)
						db.prepare(
							"UPDATE crew_item SET status='resolved',blocking_scope='none',blocked_ids='[]' WHERE work_id=? AND item_id=?",
						).run(workId, itemId)
					},
				}
				if (
					choice === 'candidate' &&
					(action.groupId !== a.groupId ||
						getAssetCandidate(project, action.candidateId)?.groupId !==
							a.groupId)
				)
					throw new DomainProjectError('conflict', '候选不属于这次失败的画面。')
				const result =
					choice === 'candidate'
						? await adoptFormalAssetCandidate(project, {
								...target,
								candidateId: action.candidateId,
								reviewedCandidateId: a.candidateId ?? undefined,
							})
						: await replaceAssetWithLocalUpload(project, {
								...target,
								kind: asset.kind,
								metadata: asset.metadata,
								imageData: Buffer.from(action.dataBase64, 'base64'),
								note: action.note,
							})
				const cachePath = await ctx.copyProjectImageToCache(
					project,
					result.asset.filePath,
				)
				ctx.publishWorkEvent(workId, {
					type: 'asset.changed',
					payload: {
						workId,
						assetId,
						revision: result.revision,
						kind: asset.kind,
						reason: choice === 'candidate' ? 'adopted' : 'uploaded',
						activeRef: result.currentContent,
						chapterIds: referencedChapters(db, workId, assetId),
						cachePath,
					},
				})
			} else {
				const bytes = await generatePlaceholderWebp(
					toPlaceholderKind(asset.kind),
				)
				signal.throwIfAborted()
				const value = await writeAssetPlaceholder(project, {
					workId,
					assetId,
					volumeId: work.volumeId,
					kind: asset.kind,
					metadata: asset.metadata,
					targetRevision: expectedRevision,
					bytes,
					signal,
					actor: 'user',
					beforeRecord() {
						claimFailure(project, input, choice)
					},
					onRecord() {
						db.prepare(
							"UPDATE asset_resolution SET result_ref=json_set(result_ref,'$.publicationPending',1) WHERE work_id=? AND failed_attempt_id=?",
						).run(workId, a.attemptId)
						db.prepare(
							"UPDATE asset_attempt SET status='placeholder',updated_at=? WHERE attempt_id=?",
						).run(Date.now(), a.attemptId)
						db.prepare(
							`UPDATE crew_item SET source_kind='placeholder',status='open',reason='补齐已发布的占位图',blocking_scope='none',blocked_ids='[]',actions='["replace"]',failed_attempt_id=NULL,target_ref=json_set(target_ref,'$.revision',?) WHERE work_id=? AND item_id=?`,
						).run(expectedRevision + 1, workId, itemId)
					},
				})
				const cachePath = await ctx.copyProjectImageToCache(
					project,
					value.asset.filePath,
				)
				ctx.publishWorkEvent(workId, {
					type: 'asset.changed',
					payload: {
						workId,
						assetId,
						revision: value.revision,
						kind: asset.kind,
						reason: 'placeholder',
						activeRef: value.currentContent,
						chapterIds: referencedChapters(db, workId, assetId),
						cachePath,
					},
				})
			}
			const result =
				choice === 'placeholder'
					? await finishPlaceholderPublication(
							ctx,
							project,
							workId,
							assetId,
							a.attemptId,
							expectedRevision,
						)
					: await refreshAssetPublications(ctx, project, workId, assetId)
			if (choice === 'skip' && result.missingRefs.includes(assetId)) {
				db.prepare(
					`UPDATE crew_item SET source_kind='missing',status='open',reason='本章仍缺少必需的画面',impact='补齐后才能发布本稿。',actions='["replace"]',failed_attempt_id=NULL WHERE work_id=? AND item_id=?`,
				).run(workId, itemId)
			}
			if (choice !== 'placeholder')
				db.prepare(
					'UPDATE asset_resolution SET result_ref=? WHERE failed_attempt_id=?',
				).run(JSON.stringify({ ...result, expectedRevision }), a.attemptId)
			const selectedReceipt = receipt(project, input)
			ctx.publishWorkEvent(workId, {
				type: 'workflow.assetChanged',
				payload: {
					workId,
					assetId,
					itemId,
					attemptId: a.attemptId,
					taskId: a.taskId,
					status: selectedReceipt.status,
					affectedChapterIds: result.affectedChapterIds,
				},
			})
			scheduler.queue.publish()
			return { receipt: selectedReceipt, ...result }
		},
	)
}
export const assetHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'attempts',
	register(registry, ctx) {
		registry.register('workflow.asset.retry', async (input, signal) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const { workId, assetId, itemId, failedAttemptId } = input
				const scheduler = ctx.ensureScheduler(workId, project)
				signal.throwIfAborted()
				const { demand, selected } = project.store.runInTransaction(() => {
					const selected = selectedResolution(project, input)
					if (selected) return { selected }
					const id = randomUUID()
					const original = claimFailure(project, input, input.mode, {
						currentAttemptId: id,
					})
					const demand = retryDemand(
						project,
						original,
						id,
						input.mode,
						input.instruction,
					)
					const scheduled = requestTask(project, demand)
					if (scheduled !== demand.executionId)
						throw new DomainProjectError('conflict', '该图已有待交付绘制。')
					return { demand }
				})
				const chosen = receipt(project, input, selected)
				if (demand) {
					ctx.publishWorkEvent(workId, {
						type: 'workflow.assetChanged',
						payload: {
							workId,
							assetId,
							itemId,
							taskId: chosen.taskId,
							attemptId: chosen.attemptId,
							status: chosen.status,
							affectedChapterIds: referencedChapters(
								project.database,
								workId,
								assetId,
							),
						},
					})
					scheduler.queue.enqueue(workId, {
						demand,
						autoStart: Boolean(ctx.deps.resolveModel),
					})
				}
				return {
					...chosen,
					failedAttemptId,
					queue: toCrewQueueSnapshotDto(scheduler.getQueueSnapshot()),
				}
			}),
		)
		registry.register('workflow.asset.adoptCandidate', async (input, signal) =>
			ctx.runWrapped(() =>
				local(ctx, input, { ...input, choice: 'candidate' }, signal),
			),
		)
		registry.register('workflow.asset.replaceUpload', async (input, signal) =>
			ctx.runWrapped(() =>
				local(ctx, input, { ...input, choice: 'upload' }, signal),
			),
		)
		registry.register('workflow.asset.usePlaceholder', async (input, signal) =>
			ctx.runWrapped(() =>
				local(ctx, input, { choice: 'placeholder' }, signal),
			),
		)
		registry.register('workflow.asset.skip', async (input, signal) =>
			ctx.runWrapped(() => local(ctx, input, { choice: 'skip' }, signal)),
		)
		registry.register('workflow.asset.proposeVisual', async (input, signal) =>
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const { workId, assetId, instruction } = input
				const failed = validateFailure(project, input)
				const asset = failureTarget(project, failed)
				const previousVisual = failed.input.description
				const candidate = failed.candidateId
					? getAssetCandidate(project, failed.candidateId)
					: undefined
				const imagePath = candidate?.filePath ?? asset.currentContent?.path
				const picture = imagePath
					? await project.readFile(imagePath)
					: undefined
				const scheduler = ctx.ensureScheduler(workId, project)
				const result = await scheduler.chatWithRole({
					workId,
					role: 'producer',
					anchorKind: 'work',
					anchorId: workId,
					signal,
					focus: {
						kind: 'asset',
						id: assetId,
						assetId,
						objectRevision: asset.revision,
					},
					message: `只提出一份新的画面方案，不调用工具，不开始绘制。只输出新构图本身。\n画面：${assetCardLabel(assetId)}\n原方案：${previousVisual}\n失败原因：${failed.error}\n创作者意见：${instruction}`,
					...(picture
						? {
								images: [
									{
										type: 'image',
										data: picture.toString('base64'),
										mimeType: 'image/webp',
									},
								],
							}
						: {}),
					proposalOnly: true,
				})
				if (result.mode !== 'completed')
					throw new DomainProjectError('conflict', '制片正在处理这次会话。')
				const proposedVisual = extractTextFromAssistantMessage(
					result.result.lastAssistantMessage,
				)?.trim()
				if (!proposedVisual || previousVisual === proposedVisual)
					throw new DomainProjectError(
						'invalid_document',
						'制片尚未给出不同的新方案。',
					)
				const proposalId = project.store.runInTransaction(() => {
					validateFailure(project, input)
					return createContentPolicyProposal({
						project,
						workId,
						task: { assetId, kind: asset.kind, promptSummary: previousVisual },
						assetLabel: assetCardLabel(assetId),
						reason: instruction,
						versionId: failed.candidateId ?? undefined,
						failedAttemptId: failed.attemptId,
						proposedVisual,
					})
				})
				const item = readItem(project, workId, input.itemId)
				return {
					proposalId,
					item,
					assetId,
					failedAttemptId: failed.attemptId,
					previousVisual,
					proposedVisual,
					reason: instruction,
					planRevision: failed.input.planRevision,
				}
			}),
		)
	},
}
