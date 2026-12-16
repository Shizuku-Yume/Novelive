import { map, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
} from '../../../agent-runtime'
import {
	applyManualBibleEdit,
	type BibleCollectionName,
	type BibleEntryByCollection,
	resolveInheritedBible,
} from '../../../domain/bible'
import { COLLECTION_LABELS } from './constants'
import { errorCard, errorResult, translateBibleError } from './errors'
import {
	buildScope,
	getCollectionArray,
	isPlainRecord,
	normalizeBibleEntryPayload,
} from './helpers'
import {
	entryDisplayLabel,
	entryLabelResolvers,
	entrySummaryText,
} from './labels'
import type {
	BibleResolveConflictDetails,
	BibleToolDeps,
	BibleToolsContext,
} from './types'

const bibleResolveConflictParams = obj({
	collection: oneOf([
		'character',
		'location',
		'relation',
		'timeline',
		'foreshadowing',
		'style',
		'glossary',
	]),
	entryId: str({ minLength: 1 }),
	resolution: oneOf(['keep_existing', 'adopt_incoming', 'merge']),
	mergedEntry: opt(map(unknown())),
	incomingEntry: opt(map(unknown())),
	targetScope: opt(oneOf(['work', 'volume', 'series'])),
	reason: str({ minLength: 1 }),
})

export function createBibleResolveConflictTool(
	ctx: BibleToolsContext,
	deps: BibleToolDeps,
) {
	return defineCrewTool<
		typeof bibleResolveConflictParams,
		BibleResolveConflictDetails
	>({
		name: 'bible_resolve_conflict',
		label: '裁决设定冲突',
		description:
			'解决继承设定或新旧设定之间的冲突（保留既有、采纳新条目或合并条目，仅资料员或制片人可用，记录改动前后）。',
		parameters: bibleResolveConflictParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'archivist' && ctx.role !== 'producer') {
				const msg =
					'仅资料员（archivist）或制片人（producer）可裁决设定冲突，当前角色无权执行此操作。'
				return errorResult(msg, {
					ok: false,
					collection: params.collection,
					entryId: params.entryId,
					resolution: params.resolution,
					errorMessage: msg,
				})
			}

			try {
				const resolved = await resolveInheritedBible(ctx.project, {
					level: 'work',
					volumeId: ctx.volumeId,
					workId: ctx.workId,
				})
				const existing = getCollectionArray(resolved, params.collection).find(
					(item) => item.id === params.entryId,
				)

				if (params.resolution === 'keep_existing' && !existing) {
					const msg = `在「${COLLECTION_LABELS[params.collection]}」中找不到指定的既有条目，无法保留。`
					return errorResult(msg, {
						ok: false,
						collection: params.collection,
						entryId: params.entryId,
						resolution: params.resolution,
						errorMessage: msg,
					})
				}

				const targetScope = buildScope(ctx, params.targetScope)
				let entryToWrite: BibleEntryByCollection[BibleCollectionName]

				if (params.resolution === 'keep_existing') {
					const cleaned = { ...(existing as Record<string, unknown>) }
					cleaned.conflict = undefined
					cleaned.status = 'confirmed'
					entryToWrite = normalizeBibleEntryPayload(
						params.collection,
						cleaned,
						existing,
					)
				} else if (params.resolution === 'adopt_incoming') {
					const incoming = params.incomingEntry ?? params.mergedEntry
					if (!isPlainRecord(incoming)) {
						const msg = '采纳新条目时必须提供新条目或合并条目数据。'
						return errorResult(msg, {
							ok: false,
							collection: params.collection,
							entryId: params.entryId,
							resolution: params.resolution,
							errorMessage: msg,
						})
					}
					const payload: Record<string, unknown> = {
						...incoming,
						id: params.entryId,
						status: 'confirmed',
					}
					payload.conflict = undefined
					entryToWrite = normalizeBibleEntryPayload(params.collection, payload)
				} else {
					const patch = params.mergedEntry ?? params.incomingEntry
					if (!isPlainRecord(patch)) {
						const msg = '合并解决冲突时必须提供合并条目（或新条目）字段。'
						return errorResult(msg, {
							ok: false,
							collection: params.collection,
							entryId: params.entryId,
							resolution: params.resolution,
							errorMessage: msg,
						})
					}
					const payload: Record<string, unknown> = {
						...(existing ?? {}),
						...patch,
						id: params.entryId,
						status: 'confirmed',
					}
					payload.conflict = undefined
					entryToWrite = normalizeBibleEntryPayload(
						params.collection,
						payload,
						existing,
					)
				}

				signal?.throwIfAborted()
				const editResult = await applyManualBibleEdit(ctx.project, {
					collection: params.collection,
					target: { volumeId: ctx.volumeId, workId: ctx.workId },
					entry: entryToWrite,
					targetScope,
					actor: ctx.role,
					sessionId: ctx.sessionId,
					signal,
				} as Parameters<typeof applyManualBibleEdit>[1])

				signal?.throwIfAborted()
				const resolutionLabel =
					params.resolution === 'keep_existing'
						? '保留既有条目'
						: params.resolution === 'adopt_incoming'
							? '采纳新条目'
							: '合并条目'
				const summaryText = `已通过「${resolutionLabel}」裁决${COLLECTION_LABELS[params.collection]}条目「${entryDisplayLabel(params.collection, entryToWrite, entryLabelResolvers(ctx, resolved))}」的冲突（原因：${deps.resolveDisplayText(sanitizeCardText(params.reason))}）。`

				const { proposal } = recordExecutedAction(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					actionKind: `bible_resolve_conflict:${params.resolution}`,
					targetKind: 'bible',
					targetId: `${params.collection}:${params.entryId}`,
					targetRevision: editResult.workRevision,
					title: '裁决设定冲突',
					summary: summaryText,
					change: {
						kind: 'text',
						before: editResult.previousEntry
							? entryDisplayLabel(
									params.collection,
									editResult.previousEntry,
									entryLabelResolvers(ctx, resolved),
								) +
								'：' +
								entrySummaryText(params.collection, editResult.previousEntry)
							: '',
						after:
							entryDisplayLabel(
								params.collection,
								editResult.entry,
								entryLabelResolvers(ctx, resolved),
							) +
							'：' +
							entrySummaryText(params.collection, editResult.entry),
					},
				})

				return {
					content: [{ type: 'text', text: summaryText }],
					details: {
						ok: true,
						collection: params.collection,
						entryId: params.entryId,
						resolution: params.resolution,
						workRevision: editResult.workRevision,
						staleAssetIds: editResult.staleAssetIds,
						proposalId: proposal.proposalId,
						summaryText,
					},
				}
			} catch (error) {
				const msg = translateBibleError(
					error,
					'裁决设定冲突失败，请检查条目字段。',
				)
				return errorResult(msg, {
					ok: false,
					collection: params.collection,
					entryId: params.entryId,
					resolution: params.resolution,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'proposal',
					status: 'running',
					title: '裁决设定冲突',
					summary: sanitizeCardText('正在处理该条目的冲突裁决…'),
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'设定冲突裁决失败',
					details?.errorMessage ?? '无法完成设定冲突裁决。',
				)
			}
			const resolutionLabel =
				details.resolution === 'keep_existing'
					? '保留既有'
					: details.resolution === 'adopt_incoming'
						? '采纳新条目'
						: '合并条目'
			return {
				cardId: details.proposalId,
				kind: 'proposal',
				status: 'success',
				title: '已完成设定冲突裁决',
				summary: sanitizeCardText(
					details.summaryText ?? '设定冲突已裁决并保存。',
				),
				fields: [
					{ label: '设定类别', value: COLLECTION_LABELS[details.collection] },
					{ label: '裁决方式', value: resolutionLabel },
					{ label: '裁决依据', value: sanitizeCardText(args.reason) },
				],
			}
		},
	})
}
