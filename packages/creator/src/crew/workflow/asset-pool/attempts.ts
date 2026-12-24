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
	transition,
} from '../../../domain/assets'
import { ExecutionStore } from '../../../domain/execution'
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
	const retry = source.requestedAttemptId
		? getAttempt(project, workId, source.requestedAttemptId)
		: undefined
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
			if (result.ok && result.versionId) {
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
			result = { ...result, ...drawn }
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
		const interrupted = controller.signal.aborted || signal.aborted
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
		if (controller.signal.aborted)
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
