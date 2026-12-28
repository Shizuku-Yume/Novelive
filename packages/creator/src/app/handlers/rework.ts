import { randomUUID } from 'node:crypto'
import { persistUiCard } from '../../agent-runtime'
import {
	assetRecordToPoolTask,
	buildPendingProposalCard,
	createContentPolicyProposal,
	findOrCreateProducerSession,
} from '../../crew'
import { validateFailure } from '../../domain/assets'
import { decisionRefFor } from '../../domain/items'
import {
	createBatch,
	invalid,
	preview,
	queueTargets,
	readBatch,
	scope,
	stop,
} from '../../domain/rework'
import { resolve } from './decisions'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const reworkHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'rework',
		register(registry, ctx) {
			registry.register('crew.rework.scope', async (i) =>
				ctx.runWrapped(async () => {
					const p = await ctx.openProjectForWork(i.workId)
					const result = scope(p, i)
					for (const t of result.targets) {
						const path = t.inputRef.upstreamResultRefs[0]?.path
						if (path) t.thumbnail = await ctx.copyProjectImageToCache(p, path)
					}
					return result
				}),
			)
			registry.register('crew.rework.preview', async (i) =>
				ctx.runWrapped(async () =>
					preview(await ctx.openProjectForWork(i.workId), i),
				),
			)
			registry.register('crew.rework.get', async (i) =>
				ctx.runWrapped(
					async () =>
						readBatch(
							await ctx.openProjectForWork(i.workId),
							i.workId,
							i.batchId,
						).batch,
				),
			)
			registry.register('crew.rework.stop', async (i) =>
				ctx.runWrapped(async () => {
					const batch = stop(
						await ctx.openProjectForWork(i.workId),
						i.workId,
						i.batchId,
					)
					ctx.publishWorkEvent(i.workId, {
						type: 'crew.reworkChanged',
						payload: batch,
					})
					return batch
				}),
			)
			registry.register('crew.rework.retryFailed', async (i) =>
				ctx.runWrapped(async () => {
					const { workId, batchId, targetIds } = i
					const p = await ctx.openProjectForWork(workId)
					const demands = p.store.runInTransaction(() =>
						queueTargets(p, workId, batchId, targetIds),
					)
					const scheduler = ctx.ensureScheduler(workId, p)
					if (demands.some((d) => d.inputRef.assetId))
						await ctx.deps.resumeImageQuota?.()
					for (const demand of demands)
						scheduler.queue.enqueue(workId, { demand, autoStart: false })
					const { batch } = readBatch(p, workId, batchId)
					ctx.publishWorkEvent(workId, {
						type: 'crew.reworkChanged',
						payload: batch,
					})
					if (ctx.deps.resolveModel) scheduler.queue.advance()
					return batch
				}),
			)
			registry.register('crew.rework.propose', async (i) =>
				ctx.runWrapped(async () => {
					const {
						workId,
						actionKind,
						targets,
						reason,
						itemId,
						failedAttemptId,
						proposedVisual,
					} = i
					const p = await ctx.openProjectForWork(workId)
					if (actionKind === 'art.desensitize') {
						if (
							!itemId ||
							!failedAttemptId ||
							!proposedVisual?.trim() ||
							targets.length !== 1 ||
							i.start ||
							i.candidateId ||
							i.referenceIds?.length ||
							(i.count && i.count !== 1)
						)
							invalid('请为一次失败提交一份待批准的画面方案。')
						const assetId = targets[0]
						const a =
							p.store.getAsset(workId, assetId) ?? invalid('找不到图片。')
						return p.store.runInTransaction(() => {
							const failed = validateFailure(p, {
								workId,
								assetId,
								itemId,
								failedAttemptId,
								expectedRevision: a.revision,
							})
							const proposalId = createContentPolicyProposal({
								project: p,
								workId,
								task: assetRecordToPoolTask(a),
								assetLabel: assetId,
								reason,
								failedAttemptId,
								proposedVisual,
							})
							return {
								proposalId,
								failedAttemptId,
								itemId,
								planRevision: failed.input.planRevision,
							}
						})
					}
					const plan = preview(p, { ...i, actionKind })
					if ((i.start || i.previewRef) && i.previewRef !== plan.previewRef)
						invalid('返工依据有变，请重新预览后再执行。')
					const { frozenTargets, usageRef, impact } = plan
					const proposalId = randomUUID(),
						batchId = randomUUID()
					p.store.runInTransaction(() => {
						const { sessionId } = findOrCreateProducerSession(p, workId)
						const title = '返工确认'
						const card = buildPendingProposalCard(proposalId, title, reason, [
							{
								label: '目标',
								value: frozenTargets.map((t) => t.targetId).join('、'),
							},
							{ label: '仅供参考的后续影响', value: impact.join('、') || '无' },
						])
						const { entryId } = persistUiCard(p, sessionId, card, {
							actor: 'assistant',
						})
						p.store.createProposal({
							proposalId,
							workId,
							sessionId,
							entryId,
							actionKind,
							status: 'pending',
							targetKind: 'work',
							targetId: workId,
							targetRevision: (
								p.store.getWork(workId) ?? invalid('找不到作品。')
							).revision,
							summary: {
								title,
								summary: reason,
								payload: { ...plan, batchId },
							},
						})
						createBatch(p, plan, proposalId, batchId)
						p.database
							.prepare(
								"UPDATE proposal SET decision_kind='execute_batch' WHERE proposal_id=?",
							)
							.run(proposalId)
					})
					if (i.start) {
						const ref =
							decisionRefFor(p, workId, proposalId) ??
							invalid('找不到返工提案。')
						await resolve(ctx, p, {
							workId,
							proposalId,
							decisionId: randomUUID(),
							itemId: ref.itemId,
							decision: 'approve',
							selection: { batchId, choice: 'execute' },
							target: ref.target,
							expectedRevision: ref.resultRevision,
						})
					}
					ctx.publishWorkEvent(workId, {
						type: 'crew.reworkChanged',
						payload: readBatch(p, workId, batchId).batch,
					})
					return { proposalId, batchId, frozenTargets, impact, usageRef }
				}),
			)
		},
	}
