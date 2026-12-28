import { randomUUID } from 'node:crypto'
import {
	attemptIsCurrent,
	completeAttempt,
	createAttempt,
	duringAttempt,
	type FrozenInput,
	failAttempt,
	getAssetCandidate,
	getAttempt,
	listAssetCandidates,
	transition,
} from '../../../domain/assets'
import {
	ExecutionStore,
	imageDeliveryCheckpoint,
} from '../../../domain/execution'
import type { SessionRecord } from '../../../domain/project'
import { referencedChapters } from '../../../domain/publication'
import { chainInput } from '../../../domain/script'
import { type AssetTaskExecutionContext, executeImage } from './executor'
import type { AssetPoolTask, AssetPoolTaskResult } from './types'

type Attempt = ReturnType<typeof getAttempt>
function freeze(
	context: AssetTaskExecutionContext,
	task: AssetPoolTask,
	assetLabel: string,
): FrozenInput {
	const { project, workId, options } = context
	const { assetId, baseAssetId, chapterId } = task
	const asset = project.store.getAsset(workId, assetId)
	const chapter = chapterId
		? project.database
				.prepare(
					'SELECT chapter_id,revision,publication_id FROM chapter WHERE work_id=? AND chapter_id=?',
				)
				.get(workId, chapterId)
		: undefined
	const ref = chapter
		? project.database
				.prepare(
					'SELECT scene_id,usage FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? AND asset_id=? ORDER BY scene_id LIMIT 1',
				)
				.get(workId, chapter.chapter_id, assetId)
		: undefined
	return {
		description: task.promptSummary ?? assetLabel,
		assetId,
		assetRevision: asset?.revision ?? 0,
		...(chapter
			? {
					chapterId,
					inputChapterRevision: Number(chapter.revision),
					...(chapter.publication_id
						? { publicationId: String(chapter.publication_id) }
						: {}),
				}
			: {}),
		...(ref ? { sceneId: String(ref.scene_id) } : {}),
		usage:
			task.kind === 'character' &&
			task.metadata?.initialVisual === true &&
			task.metadata.confirmOutfit === true
				? 'choose_outfit'
				: ref
					? String(ref.usage)
					: task.kind,
		skipInspection: task.skipInspection || !options.inspectAsset,
		baseAssetId,
		baseRef: baseAssetId
			? (project.store.getAsset(workId, baseAssetId)?.currentContent ??
				undefined)
			: undefined,
		contentRef: asset?.currentContent ?? undefined,
		planRevision: options.planRevision?.(task) ?? randomUUID(),
		upstreamResultRefs: [],
		...chainInput(project, { workId, chapterId }, baseAssetId),
	}
}

// 独立的取消源、输入和处理权属于一张图，而非画师会话或整批队列。
export async function executeAssetTask(
	context: AssetTaskExecutionContext,
	source: AssetPoolTask,
	painterSession: SessionRecord,
	supervisorSession: SessionRecord,
	assetLabel: string,
): Promise<AssetPoolTaskResult> {
	const { project, workId, groupId, options } = context
	const { assetId } = source
	const task = { ...source }
	// 同一制作任务的后章也可能用到前章尚未下载完的图。只认该任务及其接续链，
	// 不借用手动会话的结果；拒绝和漏审候选仍只从直接前驱的原章接续。
	let rejected = false
	if (!task.requestedAttemptId && options.executionId) {
		const prior = project.database
			.prepare(`SELECT a.attempt_id,r.state FROM task_execution n
			JOIN task_execution owner ON owner.work_id=n.work_id AND owner.task_id=n.task_id AND owner.task_kind=n.task_kind
			JOIN asset_attempt a ON a.execution_id=owner.execution_id AND a.work_id=n.work_id
			JOIN model_request r ON r.request_key=a.request_key AND r.target_id=a.asset_id
			WHERE n.execution_id=? AND n.work_id=? AND a.asset_id=?
			AND a.status IN ('painting','interrupted','failed','inspecting') AND r.retry_approved_at IS NULL
			AND ((r.result_ref='local-image-delivery' AND (owner.execution_id=n.execution_id OR owner.status='resumed'))
				OR (owner.execution_id=n.resumes_execution_id AND a.chapter_id IS ? AND (
					(r.state='delivered' AND EXISTS (SELECT 1 FROM asset_candidate c WHERE c.candidate_id=a.candidate_id AND c.state='pending'))
					OR (r.state='rejected' AND a.status='failed'))))
			AND NOT EXISTS(SELECT 1 FROM asset_attempt later WHERE later.work_id=a.work_id AND later.asset_id=a.asset_id AND later.rowid>a.rowid)`)
			.get(options.executionId, workId, assetId, task.chapterId ?? null)
		if (prior) {
			rejected = prior.state === 'rejected'
			task.requestedAttemptId = String(prior.attempt_id)
		}
	}
	let retry = task.requestedAttemptId
		? getAttempt(project, workId, task.requestedAttemptId)
		: undefined
	if (retry && !attemptIsCurrent(project, retry)) {
		// 已拒绝的请求没有付费结果；若依据已变化，按当前稿绘制，不接续旧请求。
		if (rejected) {
			retry = undefined
			task.requestedAttemptId = undefined
		} else
			return {
				assetId,
				kind: task.kind,
				status: 'needs_attention',
				attempts: 0,
				needsAttention: true,
				lastFeedback: '画面依据已变更，原结果已保留，请核对后再画。',
			}
	}
	// 等到实际领到槽位再看通道，前一张可能刚用完额度。未发不建尝试，已有候选和本地下载继续交付。
	const pause = await options.readImagePause?.()
	if (pause) {
		const local =
			retry?.requestKey &&
			imageDeliveryCheckpoint(
				project,
				workId,
				assetId,
				retry.input.assetRevision ?? 0,
				retry.requestKey,
			)?.available
		const pending = retry
			? retry.candidateId &&
				getAssetCandidate(project, retry.candidateId)?.state === 'pending'
			: listAssetCandidates(project, workId, assetId).some(
					(c) => c.state === 'pending',
				)
		if (!local && !pending)
			return {
				assetId,
				kind: task.kind,
				status: 'needs_attention',
				attempts: 0,
				needsAttention: true,
				imagePause: true,
				lastFeedback: pause,
			}
	}
	const frozen = retry?.input ?? freeze(context, task, assetLabel)
	const controller = new AbortController()
	const signal = context.signal
		? AbortSignal.any([context.signal, controller.signal])
		: controller.signal
	const store = new ExecutionStore(project)
	const sessionId = painterSession.sessionId
	let current: Attempt | undefined
	let unknown = false
	function report(a: Attempt) {
		const { taskId, attemptId, itemId, status } = a
		options.onImageEvent?.({
			type: 'asset_attempt',
			workId,
			taskId,
			attemptId,
			itemId,
			status,
			assetId,
			sessionId,
			affectedChapterIds: referencedChapters(project.database, workId, assetId),
		})
	}
	function settleExecution(a: Attempt) {
		if (!retry && !options.executionId)
			store.deliver(a.executionId, a.attemptId)
	}
	function open() {
		if (current) {
			current = getAttempt(project, workId, current.attemptId)
			report(
				transition(project, current, 'failed', {
					error: '此候选未能通过绘制或检查。',
				}),
			)
			settleExecution(current)
		}
		const next =
			retry ??
			createAttempt(project, {
				workId,
				assetId,
				sessionId,
				input: frozen,
				groupId,
				executionId: options.executionId,
				itemId: current?.itemId,
				taskId: current?.taskId,
				instruction: current?.instruction,
			})
		current = transition(project, next, 'painting', {
			sessionId,
			supervisorId: supervisorSession.sessionId,
			groupId,
			executionId: options.executionId,
		})
		task.currentAttemptId = current.attemptId
		report(current)
		return current
	}
	const inspect = options.inspectAsset
	const paint = options.paintAsset
	const hooks = {
		async paint(input: Parameters<typeof paint>[0]) {
			if (retry?.candidateId && attemptIsCurrent(project, retry)) {
				const candidate = getAssetCandidate(project, retry.candidateId)
				if (
					candidate?.state === 'pending' &&
					candidate.targetRevision === retry.input.assetRevision &&
					candidate.workId === workId &&
					candidate.assetId === assetId
				) {
					current = transition(project, retry, 'inspecting', {
						executionId: options.executionId,
						sessionId,
						supervisorId: supervisorSession.sessionId,
					})
					task.currentAttemptId = current.attemptId
					report(current)
					return {
						ok: true as const,
						versionId: candidate.candidateId,
						filePath: candidate.filePath,
						promptSummary: candidate.promptSummary ?? undefined,
						attempt: current,
					}
				}
			}
			let a = open()
			const retryFeedback = [input.retryFeedback, a.instruction]
				.filter(Boolean)
				.join('\n')
			const result = await duringAttempt(project, a, controller, () =>
				paint({ ...input, retryFeedback: retryFeedback || undefined }),
			)
			if (!result.ok) unknown = Boolean(result.requestUncertain)
			if (
				result.versionId &&
				(result.ok || a.input.usage === 'choose_outfit')
			) {
				const candidate = getAssetCandidate(project, result.versionId)
				if (
					candidate &&
					candidate.assetId === assetId &&
					candidate.workId === workId
				) {
					a = transition(project, a, 'painting', {
						candidateId: candidate.candidateId,
						groupId: candidate.groupId,
					})
					current = a
					options.onImageEvent?.({
						type: 'asset_candidate',
						workId,
						assetId,
						candidateId: candidate.candidateId,
						groupId: candidate.groupId,
						sessionId,
						itemId: a.itemId,
					})
				}
			}
			return result.ok ? { ...result, attempt: a } : result
		},
		inspect: inspect
			? async (attempt: Attempt, input: Parameters<typeof inspect>[0]) => {
					const a = transition(project, attempt, 'inspecting', {
						candidateId: input.versionId,
					})
					current = a
					report(a)
					const result = await duringAttempt(project, a, controller, () =>
						inspect(input),
					)
					if (!result.approved) unknown = Boolean(result.requestUncertain)
					return result
				}
			: undefined,
	}
	let result: AssetPoolTaskResult
	// 途中这张图已经换上正式版本（监修选了另一张，或创作者自己换的）：缺口已补上。
	const alreadyDrawn = () => {
		const asset = project.store.getAsset(workId, assetId)
		return (
			current &&
			frozen.usage !== 'choose_outfit' &&
			asset?.status === 'drawn' &&
			asset.currentContent &&
			asset.revision > (frozen.assetRevision ?? 0) &&
			// 章节、画风、基准图都没变，变的只有这张图自己。
			attemptIsCurrent(project, {
				...current,
				input: { ...current.input, assetRevision: asset.revision },
			})
		)
	}
	const drawn: AssetPoolTaskResult = {
		assetId,
		kind: task.kind,
		status: 'approved',
		attempts: 1,
		needsAttention: false,
	}
	try {
		result = await executeImage(
			{ ...context, signal },
			task,
			painterSession,
			supervisorSession,
			assetLabel,
			hooks,
		)
		if (result.status === 'needs_attention' && alreadyDrawn())
			result = { ...result, ...drawn, imagePause: undefined }
	} catch (error) {
		if (current && !context.signal?.aborted && alreadyDrawn()) result = drawn
		else if (current) {
			const a = getAttempt(project, workId, current.attemptId)
			const stale = !attemptIsCurrent(project, a)
			const final = context.signal?.aborted
				? transition(project, a, 'interrupted')
				: stale
					? transition(project, a, 'superseded', {
							error: '依据已变更，保留候选。',
						})
					: failAttempt(
							project,
							a,
							'绘制中断，没有拿到结果。',
							signal.aborted ? 'interrupted' : 'failed',
						)
			report(final)
			settleExecution(final)
			if (stale)
				return {
					assetId,
					kind: task.kind,
					status: 'needs_attention',
					attempts: 1,
					needsAttention: true,
					lastFeedback: final.error ?? undefined,
				}
			throw error
		} else throw error
	}
	if (!current) return result
	const a = getAttempt(project, workId, current.attemptId)
	const asset = project.store.getAsset(workId, assetId)
	let final: Attempt
	if (context.signal?.aborted) {
		final = transition(project, a, 'interrupted')
	} else if (
		result.status === 'approved' &&
		a.input.usage === 'choose_outfit'
	) {
		final = transition(project, a, 'candidate')
	} else if (result.status === 'approved' && asset?.currentContent) {
		final = completeAttempt(project, a, asset.currentContent)
	} else if (result.status !== 'placeholder' && !attemptIsCurrent(project, a)) {
		final = transition(project, a, 'superseded', {
			error: '依据已变更，保留候选。',
		})
	} else {
		const interrupted = signal.aborted || result.status === 'aborted'
		const uncertain =
			unknown ||
			Boolean(
				a.requestKey &&
					project.database
						.prepare(
							"SELECT 1 FROM model_request WHERE request_key=? AND state IN ('requested','accepted','unknown') AND COALESCE(result_ref,'')!='local-image-delivery'",
						)
						.get(a.requestKey),
			)
		final = failAttempt(
			project,
			a,
			result.lastFeedback ??
				(interrupted ? '已单独中止这张图。' : '未获得可用画面。'),
			uncertain ? 'unknown' : interrupted ? 'interrupted' : 'failed',
		)
		if (interrupted)
			result = {
				...result,
				status: 'needs_attention',
				needsAttention: true,
				lastFeedback: final.error ?? undefined,
			}
	}
	report(final)
	settleExecution(final)
	return result
}
