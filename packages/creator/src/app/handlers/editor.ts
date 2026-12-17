import { randomUUID } from 'node:crypto'
import { persistUiCard } from '../../agent-runtime'
import type { CommandInput } from '../../contract'
import {
	buildPendingProposalCard,
	findOrCreateProducerSession,
} from '../../crew'
import {
	applyDraft,
	previewImpact,
	retryDraftPublication,
} from '../../domain/impact'
import { decisionRefFor, itemSequence } from '../../domain/items'
import { DomainProjectError } from '../../domain/project'
import { currentPublicationId } from '../../domain/publication'
import {
	prepareMarkSuggestions,
	writeMarkSuggestions,
} from '../../domain/script'
import { publishItems } from './items'
import { applySessionEffects } from './proposals'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const impactHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'impact',
		register(registry, ctx) {
			const preview = (i: CommandInput<'editor.previewImpact'>) =>
				ctx.runWrapped(async () =>
					previewImpact(await ctx.openProjectForWork(i.workId), i),
				)
			const apply = (i: CommandInput<'editor.applyDraft'>) =>
				ctx.runWrapped(async () => {
					const p = await ctx.openProjectForWork(i.workId)
					const { receipt, demands, abortSessionIds, update, syncFailure } =
						await applyDraft(p, i)
					if (update) {
						ctx.publishWorkEvent(i.workId, {
							type: 'chapter.changed',
							payload: {
								workId: i.workId,
								...update,
								revision: String(update.chapterRevision),
								reason: 'republish',
							},
						})
					}
					if (abortSessionIds.length)
						applySessionEffects(ctx, p, i.workId, {
							front: false,
							abortSessionIds,
						})
					if (demands.length) {
						const scheduler = ctx.ensureScheduler(i.workId, p)
						for (const demand of demands)
							scheduler.queue.enqueue(i.workId, { demand, autoStart: false })
						if (ctx.deps.resolveModel) scheduler.queue.advance()
					}
					if (syncFailure) {
						// The draft is already committed; preserve the failure for
						// diagnostics without asking the renderer to save it again.
						console.error('Editor publication pending', syncFailure.cause)
						return { ...receipt, syncPending: true }
					}
					return receipt
				})
			registry.register('editor.previewImpact', preview)
			registry.register('workflow.stage.preview', preview)
			registry.register('editor.retrySync', ({ workId, chapterId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					const result = await retryDraftPublication(project, workId, chapterId)
					if (result?.changed) {
						ctx.publishWorkEvent(workId, {
							type: 'chapter.changed',
							payload: {
								workId,
								chapterId,
								chapterRevision: result.publication.chapterRevision,
								revision: String(result.publication.chapterRevision),
								publicationId: result.publication.publicationId,
								reason: 'republish',
							},
						})
					}
					return {
						playable: Boolean(currentPublicationId(project, workId, chapterId)),
					}
				}),
			)
			registry.register('editor.applyDraft', apply)
			registry.register('workflow.stage.apply', apply)
			registry.register('editor.proposeMarks', (i) =>
				ctx.runWrapped(async () => {
					const { workId, chapterId, marks, reason } = i
					const p = await ctx.openProjectForWork(workId)
					const work = p.store.getWork(workId)
					if (!work)
						throw new DomainProjectError('not_found', '找不到这部作品。')
					const chapter = p.store.getChapter(workId, chapterId)
					if (!chapter)
						throw new DomainProjectError('not_found', '作品中找不到这一章。')
					const prepared = await prepareMarkSuggestions(
						p,
						work.volumeId,
						{ workId, chapterId },
						marks,
					)
					if (!prepared.length)
						throw new DomainProjectError('conflict', '这些标记已在作品中定义。')
					const beforeSeq = itemSequence(p, workId)
					const proposalId = randomUUID()
					const summaryText =
						reason?.trim() ||
						`新增自定义标记：${prepared.map((m) => m.name).join('、')}`
					const markSuggestions = p.store.runInTransaction(() => {
						// Supersede any earlier pending mark proposal for this chapter.
						const prior = p.database
							.prepare(
								`SELECT proposal_id FROM proposal
								WHERE work_id = ? AND action_kind = 'propose_marks' AND status = 'pending'
								AND json_extract(summary_json, '$.payload.chapterId') = ?`,
							)
							.all(workId, chapterId) as Array<{ proposal_id: string }>
						for (const row of prior) {
							p.database
								.prepare(
									"UPDATE proposal SET status = 'expired', resolved_at = ? WHERE proposal_id = ?",
								)
								.run(Date.now(), row.proposal_id)
						}
						const suggestions = writeMarkSuggestions(
							p.database,
							{ workId, chapterId },
							prepared,
						)
						// Keep one authoritative crew_item (the proposal item with decisionRef)
						// instead of duplicating each pending_action row as a separate item.
						for (const s of suggestions) {
							p.database
								.prepare(
									"DELETE FROM crew_item WHERE work_id = ? AND source_kind = 'custom-mark' AND source_id = ?",
								)
								.run(workId, s.id)
						}
						const { sessionId } = findOrCreateProducerSession(p, workId)
						const title = '自定义标记提案'
						const card = buildPendingProposalCard(
							proposalId,
							title,
							summaryText,
							[
								{ label: '章节', value: chapter.title },
								{
									label: '标记',
									value: prepared.map((m) => m.name).join('、'),
								},
							],
						)
						const { entryId } = persistUiCard(p, sessionId, card, {
							actor: 'assistant',
						})
						p.store.createProposal({
							proposalId,
							workId,
							sessionId,
							entryId,
							actionKind: 'propose_marks',
							status: 'pending',
							targetKind: 'work',
							targetId: workId,
							targetRevision: work.revision,
							summary: {
								title,
								summary: summaryText,
								payload: {
									chapterId,
									marks: prepared,
									suggestionIds: suggestions.map((s) => s.id),
								},
							},
						})
						p.database
							.prepare(
								"UPDATE crew_item SET chapter_id = ? WHERE work_id = ? AND source_kind = 'proposal' AND source_id = ?",
							)
							.run(chapterId, workId, proposalId)
						return suggestions
					})
					const decisionRef = decisionRefFor(p, workId, proposalId)
					if (!decisionRef)
						throw new DomainProjectError('not_found', '找不到标记提案。')
					publishItems(ctx, p, workId, beforeSeq)
					return {
						proposalId,
						itemId: decisionRef.itemId,
						decisionRef,
						markSuggestions,
					}
				}),
			)
		},
	}
