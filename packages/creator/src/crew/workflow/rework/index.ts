import type { ReworkPreview, ReworkTarget } from '../../../contract/rework'
import {
	attemptForTask,
	chapterHeading,
	createAssetCandidateGroup,
	createAttempt,
	duringAttempt,
	failAttempt,
	getAssetCandidate,
	getAttempt,
	transition,
	withAssetCandidateGroup,
} from '../../../domain/assets'
import {
	type ProductionDemand,
	unverifiedImageRequests,
} from '../../../domain/execution'
import { outlineActions } from '../../../domain/impact'
import { finishItem } from '../../../domain/items'
import type { DomainProject } from '../../../domain/project'
import { currentPublicationId } from '../../../domain/publication'
import {
	controllers,
	invalid,
	readBatch,
	stillCurrent,
} from '../../../domain/rework'
import { freezeChain } from '../../../domain/script'
import { findOrCreateAssetSessions } from '../asset-pool'
import { latestDirectionEntries } from '../plan/dispatch'
import { executeProjected } from '../projection'
import type { WorkRunOutcome } from '../queue'
import {
	assetRecordToPoolTask,
	defaultPaintAsset,
	findOrCreateAnchoredSession,
	prepareWriterExecution,
	publishStepExecutor,
	type StepExecutionContext,
} from '../steps'
import { directPrompt } from '../steps/direct'

async function redraw(
	ctx: StepExecutionContext,
	d: ProductionDemand,
	plan: ReworkPreview,
	t: ReworkTarget,
	signal: AbortSignal,
) {
	const { project: p } = ctx
	const { workId, taskId, executionId } = d
	const { targetId: assetId, inputRef } = t
	const a = p.store.getAsset(workId, assetId) ?? invalid('图片已被移除。')
	const volumeId = (p.store.getWork(workId) ?? invalid('找不到作品。')).volumeId
	const task = assetRecordToPoolTask(a, inputRef.chapterId)
	task.promptSummary = [task.promptSummary, plan.reason]
		.filter(Boolean)
		.join('\n')
	const { painterSession } = await findOrCreateAssetSessions(
		p,
		workId,
		task,
		signal,
	)
	p.database
		.prepare(
			"UPDATE task_execution SET session_id=? WHERE execution_id=? AND status='running'",
		)
		.run(painterSession.sessionId, executionId)
	const row = p.database
		.prepare('SELECT group_id FROM rework_target WHERE task_id=?')
		.get(taskId)
	const groupId = row?.group_id
		? String(row.group_id)
		: createAssetCandidateGroup(p, workId, [assetId])
	p.database
		.prepare('UPDATE rework_target SET group_id=? WHERE task_id=?')
		.run(groupId, taskId)
	// A user declining an option does not authorize an extra generation.
	const delivered = p.database.prepare(
		`SELECT candidate_id FROM asset_candidate WHERE group_id=? AND asset_id=? AND work_id=?
		 AND (state <> 'rejected' OR inspection_summary LIKE '用户放弃%') ORDER BY rowid`,
	)
	const outputs = new Set<string>()
	// 普通批次使用独立的调度编号；逐张核对的任务指向被批准的原图。
	const retry =
		d.targetId === assetId
			? (attemptForTask(p, workId, taskId) ?? invalid('找不到原图的绘制记录。'))
			: undefined
	if (retry) task.promptSummary = retry.input.description
	const { sessionId } = painterSession
	return withAssetCandidateGroup(p, workId, groupId, async () => {
		for (;;) {
			for (const row of delivered.all(groupId, assetId, workId))
				outputs.add(String(row.candidate_id))
			if (outputs.size >= plan.count) return JSON.stringify([...outputs])
			signal.throwIfAborted()
			if (unverifiedImageRequests(p, workId).has(assetId))
				invalid('这张图还有一次绘制没有结果，请先继续制作。')
			const controller = new AbortController()
			const attempt =
				retry ??
				createAttempt(p, {
					workId,
					taskId,
					executionId,
					groupId,
					sessionId,
					assetId,
					input: {
						...inputRef,
						sourceCandidateId: t.candidateId,
						referenceIds: plan.referenceIds,
						sceneId: t.uses[0]?.sceneId,
						usage: t.uses[0]?.usage ?? task.kind,
						description: task.promptSummary ?? plan.reason,
						planRevision: plan.previewRef,
					},
				})
			const painting = transition(p, attempt, 'painting', {
				executionId,
				sessionId,
			})
			const get = () => getAttempt(p, workId, attempt.attemptId)
			try {
				const next = await duringAttempt(p, painting, controller, () =>
					defaultPaintAsset(ctx, workId, volumeId, {
						task: { ...task, currentAttemptId: attempt.attemptId },
						fresh: true,
						attempt: outputs.size + 1,
						maxAttempts: plan.count,
						painterSession,
						signal: AbortSignal.any([signal, controller.signal]),
					}),
				)
				signal.throwIfAborted()
				if (!next.ok) throw new Error(next.errorMessage)
				const candidate = next.versionId
					? getAssetCandidate(p, next.versionId)
					: null
				if (
					!candidate ||
					candidate.groupId !== groupId ||
					candidate.assetId !== assetId ||
					candidate.workId !== workId ||
					candidate.state !== 'pending' ||
					outputs.has(candidate.candidateId)
				)
					invalid('未收到本轮的新候选。')
				transition(p, get(), 'candidate', {
					candidateId: candidate.candidateId,
					groupId,
				})
				outputs.add(candidate.candidateId)
				if (retry) finishItem(p, workId, retry.itemId, 'resolved')
			} catch (e) {
				const why = e instanceof Error ? e.message : String(e)
				if (unverifiedImageRequests(p, workId).has(assetId))
					failAttempt(p, get(), why, 'unknown', 'candidate')
				else {
					transition(p, get(), signal.aborted ? 'interrupted' : 'failed', {
						error: why,
					})
					if (retry && !signal.aborted)
						finishItem(p, workId, retry.itemId, 'resolved')
				}
				throw e
			}
			// 一次核对只授权重发这一张，不追加其他候选。
			if (retry && outputs.size < plan.count)
				invalid('已补回这张图，其他候选尚未绘制。')
		}
	})
}

async function roleWork(
	ctx: StepExecutionContext,
	plan: ReworkPreview,
	t: ReworkTarget,
	signal: AbortSignal,
) {
	const { project: p, runtime } = ctx
	const { workId, actionKind, reason } = plan
	const volumeId = (p.store.getWork(workId) ?? invalid('找不到作品。')).volumeId
	const role =
		actionKind === 'resynthesize_volume'
			? 'archivist'
			: actionKind === 'redo_chapter'
				? 'writer'
				: actionKind === 'restage_chapter'
					? 'director'
					: 'reviewer'
	const { chapterId } = t.inputRef
	const chapter = chapterId ? p.store.getChapter(workId, chapterId) : undefined
	const session = findOrCreateAnchoredSession(p, {
		workId,
		role,
		anchorKind: chapter ? 'chapter' : 'volume',
		anchorId: chapterId ?? volumeId,
		origin: 'pipeline',
		title: '返工：' + t.targetId,
	})
	if (ctx.executionId)
		p.database
			.prepare(
				"UPDATE task_execution SET session_id=? WHERE execution_id=? AND status='running'",
			)
			.run(session.sessionId, ctx.executionId)
	const before =
		role === 'director'
			? 0
			: (p.store.listSessionEntries(session.sessionId).at(-1)?.seq ?? 0)
	if (role === 'writer') {
		if (!chapter) invalid('找不到返工章节。')
		const writer = await prepareWriterExecution(ctx, workId, chapter, session, {
			signal,
			instruction: `目标：${t.targetId}\n返工要求：${reason}`,
			inputRef: t.inputRef,
		})
		signal.throwIfAborted()
		const after =
			p.store.getChapter(workId, chapter.chapterId) ??
			invalid('返工章节已移除。')
		if (writer.delivered && after.revision > chapter.revision)
			return chapterId + ':' + after.revision
		invalid('编剧未交付有效的本章剧本。')
	}
	const prompt =
		role === 'director' && chapter
			? {
					text: await directPrompt(p, chapter, reason),
					displaySummary: `重排${chapterHeading(chapter)}的演出：${reason}`,
				}
			: {
					text:
						(role === 'reviewer'
							? '请用 review_submit 重新审校本章。'
							: '请用 bible_write 只重新综合本卷大纲。') +
						`\n目标：${t.targetId}\n返工要求：${reason}`,
					displaySummary: `${role === 'reviewer' ? '重新审校本章' : '重新整理大纲'}：${reason}`,
				}
	await ctx.runRoleTurn({
		project: p,
		runtime,
		workId,
		volumeId,
		chapterId,
		session,
		prompt,
		signal,
		inputRef: t.inputRef,
	})
	signal.throwIfAborted()
	const entries =
		role === 'director'
			? latestDirectionEntries(p, session.sessionId)
			: p.store.listSessionEntries(session.sessionId)
	for (const entry of entries) {
		if (entry.seq <= before || entry.kind !== 'tool') continue
		const msg = entry.content.message as {
			toolName: string
			isError?: boolean
			details?: Record<string, unknown>
		}
		const detail = msg?.details
		if (!detail || msg.isError) continue
		if (
			role === 'archivist' &&
			msg.toolName === 'bible_write' &&
			detail.collection === 'outline' &&
			detail.entryId === volumeId &&
			detail.changed
		)
			return entry.entryId
		if (detail.chapterId !== chapterId) continue
		if (
			role === 'director' &&
			msg.toolName === 'art_direct' &&
			detail.sceneUpdated
		)
			return entry.entryId
		if (
			role === 'reviewer' &&
			msg.toolName === 'review_submit' &&
			detail.ok &&
			detail.record
		)
			return entry.entryId
	}
	invalid('本轮没有交付目标对应的成果。')
}

async function redoOutline(
	ctx: StepExecutionContext,
	plan: ReworkPreview,
	t: ReworkTarget,
	signal: AbortSignal,
) {
	const { project } = ctx
	const { workId } = plan
	const chapterId = t.targetId
	let output: string | null = null
	for (const step of plan.impact) {
		signal.throwIfAborted()
		const chapter =
			project.store.getChapter(workId, chapterId) ??
			invalid('找不到目录后继章。')
		if (step === 'chapter_publish') {
			const result = await executeProjected(ctx, publishStepExecutor, {
				workId,
				chapter,
				volumeId: chapter.volumeId,
				stepId: step,
				signal,
			})
			if (result.needsAttention)
				invalid('目录改编成果未能发布，请检查剧本和素材。')
			if (result.ran)
				output =
					currentPublicationId(project, workId, chapterId) ??
					invalid('当前修订没有可玩发布。')
			return { output, halt: result.haltOutcome }
		}
		const actionKind = outlineActions[step]
		// 拆出的新章尚无剧本；导演和审校从前一步实际交付的修订取快照。
		const frozen = await freezeChain(project, chapter)
		if (frozen) t.inputRef = frozen
		output = await roleWork(ctx, { ...plan, actionKind }, t, signal)
	}
	return { output }
}

/** 新稿或新调度只是半成品：返回还要接着走的章节和已经做完的步骤。 */
function followUp(p: DomainProject, plan: ReworkPreview, t: ReworkTarget) {
	const { chapterId } = t.inputRef
	if (!chapterId || t.kind === 'outline') return
	// 审稿意见还没了结：先回到复审，不越过它发布。
	const disputed = p.database
		.prepare(
			"SELECT 1 FROM crew_item WHERE work_id=? AND chapter_id=? AND source_kind='review_recovery' AND status='open'",
		)
		.get(plan.workId, chapterId)
	if (disputed) return
	if (plan.actionKind === 'redo_chapter')
		return { chapterId, done: ['chapter_write'] }
	if (plan.actionKind === 'restage_chapter' || plan.repaintIds)
		return {
			chapterId,
			done: ['chapter_write', 'chapter_review', 'chapter_direct'],
		}
}

export async function runRework(
	ctx: StepExecutionContext,
	d: ProductionDemand,
	signal?: AbortSignal,
): Promise<
	| { outcome: WorkRunOutcome; next?: { chapterId: string; done: string[] } }
	| undefined
> {
	const { project: p } = ctx
	const { workId, taskId, executionId } = d
	const row = p.database
		.prepare('SELECT * FROM rework_target WHERE work_id=? AND task_id=?')
		.get(workId, taskId)
	if (!row) return
	const batchId = String(row.batch_id)
	const { plan } = readBatch(p, workId, batchId)
	const t =
		plan.frozenTargets.find((x) => x.targetId === row.target_id) ??
		invalid('冻结清单中找不到该返工目标。')
	// 每次领单（含续作）都只授权这一章冻结的图片，不能借用整批或全章的待画清单。
	if (plan.actionKind === 'repaint')
		ctx.repaintIds = new Set(
			t.repaintIds ?? invalid('本章缺少冻结的重画清单，请重新预览。'),
		)
	// 上次停在后续步骤里：成果已经有了，从后续接着走。
	if (row.status === 'success')
		return { outcome: { status: 'done' }, next: followUp(p, plan, t) }
	const emit = () => ctx.options.onRework?.(readBatch(p, workId, batchId).batch)
	const finish = p.database.prepare(
		"UPDATE rework_target SET status=?,output_ref=?,error_ref=? WHERE task_id=? AND status='running'",
	)
	if (
		!p.database
			.prepare(
				"UPDATE rework_target SET status='running',execution_id=? WHERE task_id=? AND status IN ('running','queued')",
			)
			.run(executionId, taskId).changes
	)
		return { outcome: { status: 'needs_attention', disposition: 'superseded' } }
	const controller = new AbortController()
	controllers.set(taskId, controller)
	const combined = signal
		? AbortSignal.any([controller.signal, signal])
		: controller.signal
	try {
		emit()
		// 已写回的场次会推进这次返工的冻结版本；外部修改仍由 stillCurrent 拦下。
		if (
			plan.actionKind === 'restage_chapter' &&
			d.inputRef.chapterSnapshotRef &&
			d.inputRef.chapterId === t.inputRef.chapterId
		)
			t.inputRef = d.inputRef
		if (!stillCurrent(p, plan, t)) {
			const error = '依据已变更，请重新预览。'
			finish.run('stale', null, error, taskId)
			if (d.targetId === t.inputRef.assetId && t.inputRef.assetId) {
				const retry =
					attemptForTask(p, workId, taskId) ?? invalid('找不到原图的绘制记录。')
				transition(p, retry, 'superseded', { error })
				finishItem(p, workId, retry.itemId, 'superseded')
			}
			return {
				outcome: { status: 'needs_attention', disposition: 'superseded' },
			}
		}
		if (t.kind === 'outline') {
			const { output, halt } = await redoOutline(ctx, plan, t, combined)
			combined.throwIfAborted()
			finish.run('success', output, null, taskId)
			return { outcome: halt ?? { status: 'done' } }
		}
		// 图已经标成过期，剩下的交给配图步骤。
		if (plan.repaintIds) {
			finish.run('success', null, null, taskId)
			return { outcome: { status: 'done' }, next: followUp(p, plan, t) }
		}
		if (t.inputRef.chapterId) {
			const frozen = await freezeChain(p, {
				workId,
				volumeId: (p.store.getWork(workId) ?? invalid('找不到作品。')).volumeId,
				chapterId: t.inputRef.chapterId,
			})
			if (frozen) t.inputRef = frozen
		}
		const result = t.inputRef.assetId
			? await redraw(ctx, d, plan, t, combined)
			: await roleWork(ctx, plan, t, combined)
		combined.throwIfAborted()
		finish.run('success', result, null, taskId)
		return { outcome: { status: 'done' }, next: followUp(p, plan, t) }
	} catch (e) {
		const detail = e instanceof Error ? e.message : String(e)
		// 剧本和演出断在半路，和普通制作一样留着任务，点继续就接着做；图片批次在对比页逐张重试。
		const resumable =
			!t.inputRef.assetId && !signal?.aborted && !controller.signal.aborted
		finish.run(
			signal?.aborted || resumable ? 'queued' : 'failed',
			null,
			detail,
			taskId,
		)
		if (resumable) return { outcome: { status: 'needs_attention', detail } }
		return {
			outcome: {
				status: signal?.aborted ? 'paused' : 'needs_attention',
				detail,
				disposition: 'superseded',
			},
		}
	} finally {
		controllers.delete(taskId)
		emit()
	}
}
