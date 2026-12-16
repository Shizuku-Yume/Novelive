import { isDeepStrictEqual } from 'node:util'
import { map, obj, oneOf, opt, str, unknown } from '@earendil-works/pi-schema'
import {
	formatVersion,
	projectFiles,
	type VolumeDigest,
	type VolumeSkeleton,
} from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
} from '../../../agent-runtime'
import { volumeDisplayLabel } from '../../../domain/assets'
import {
	applyManualBibleEdit,
	BibleEntryValidationError,
	resolveInheritedBible,
} from '../../../domain/bible'
import {
	BIBLE_WRITE_DESCRIPTION,
	BIBLE_WRITE_FIELDS,
	COLLECTION_LABELS,
	ENTITY_ID_RE,
	SCOPE_LABELS,
} from './constants'
import {
	describeBibleValidation,
	errorCard,
	errorResult,
	translateBibleError,
} from './errors'
import {
	buildScope,
	describeBibleWriteProgress,
	getCollectionArray,
	isOutlineReady,
	normalizeBibleEntryPayload,
} from './helpers'
import {
	entryDisplayLabel,
	entryLabelResolvers,
	entrySummaryText,
} from './labels'
import type {
	BibleToolDeps,
	BibleToolsContext,
	BibleWriteDetails,
} from './types'

const bibleWriteParams = obj({
	collection: oneOf([
		'character',
		'location',
		'relation',
		'timeline',
		'foreshadowing',
		'style',
		'glossary',
		'outline',
	]),
	entry: map(unknown()),
	targetScope: opt(oneOf(['work', 'volume', 'series'])),
	summary: opt(str()),
})

export function createBibleWriteTool(
	ctx: BibleToolsContext,
	deps: BibleToolDeps,
) {
	const workScope = {
		level: 'work' as const,
		volumeId: ctx.volumeId,
		workId: ctx.workId,
	}
	return defineCrewTool<typeof bibleWriteParams, BibleWriteDetails>({
		name: 'bible_write',
		label: '写入或更新设定集',
		description: BIBLE_WRITE_DESCRIPTION,
		parameters: bibleWriteParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (ctx.role !== 'archivist' && ctx.role !== 'producer') {
				const msg =
					'仅资料员（archivist）或制片人（producer）可写入或修改设定集，当前角色无权执行此操作。'
				return errorResult<BibleWriteDetails>(msg, {
					ok: false,
					collection: params.collection,
					errorMessage: msg,
				})
			}

			try {
				if (params.collection === 'outline') {
					const raw = params.entry
					const digestText =
						typeof raw.summary === 'string'
							? raw.summary
							: typeof raw.digestSummary === 'string'
								? raw.digestSummary
								: undefined
					if (
						typeof raw.overview !== 'string' &&
						!Array.isArray(raw.chapters) &&
						digestText === undefined
					) {
						const msg = '分卷大纲未保存：请提供大纲概览、章节大纲或分卷摘要。'
						return errorResult<BibleWriteDetails>(
							`${msg} 参数 entry 使用 ${BIBLE_WRITE_FIELDS.outline}。`,
							{
								ok: false,
								collection: 'outline',
								errorMessage: msg,
							},
						)
					}
					const [previousSkeleton, previousDigest, resolved] =
						await Promise.all([
							ctx.project.readOptional(projectFiles.skeleton(ctx.volumeId)),
							ctx.project.readOptional(projectFiles.digest(ctx.volumeId)),
							resolveInheritedBible(ctx.project, workScope),
						])

					let skeleton = previousSkeleton
					if (typeof raw.overview === 'string' || Array.isArray(raw.chapters)) {
						skeleton = {
							formatVersion,
							volumeId: ctx.volumeId,
							overview:
								typeof raw.overview === 'string'
									? raw.overview
									: (previousSkeleton?.overview ?? ''),
							chapters: Array.isArray(raw.chapters)
								? (raw.chapters as VolumeSkeleton['chapters'])
								: (previousSkeleton?.chapters ?? []),
						}
					}
					const digest: VolumeDigest | undefined =
						digestText === undefined
							? previousDigest
							: { formatVersion, volumeId: ctx.volumeId, summary: digestText }
					const changedSkeleton =
						skeleton && !isDeepStrictEqual(previousSkeleton, skeleton)
							? skeleton
							: undefined
					const changedDigest =
						digest && !isDeepStrictEqual(previousDigest, digest)
							? digest
							: undefined
					const progress = describeBibleWriteProgress(
						resolved,
						isOutlineReady(ctx, skeleton, digest),
					)
					if (!changedSkeleton && !changedDigest) {
						const summaryText = `${volumeDisplayLabel(ctx.volumeId)}的大纲已保存且内容完全相同，未重复写入。`
						return {
							content: [
								{
									type: 'text',
									text: `${summaryText}无需再提交相同内容。\n${progress}`,
								},
							],
							details: {
								ok: true,
								changed: false,
								collection: 'outline',
								entryId: ctx.volumeId,
								scopeLevel: 'volume',
								summaryText,
							},
						}
					}

					const summaryText =
						(params.summary !== undefined
							? deps.resolveDisplayText(sanitizeCardText(params.summary))
							: undefined) ??
						`已更新${volumeDisplayLabel(ctx.volumeId)}的大纲设定。`
					const { workRevision, proposal } = await ctx.project.withFileRollback(
						signal,
						async (files) => {
							if (changedSkeleton) {
								await files.write(
									projectFiles.skeleton(ctx.volumeId),
									changedSkeleton,
								)
							}
							if (changedDigest) {
								await files.write(
									projectFiles.digest(ctx.volumeId),
									changedDigest,
								)
							}
							signal?.throwIfAborted()
							return ctx.project.store.runInTransaction(() => {
								const workRevision = ctx.project.store.bumpWorkRevision(
									ctx.workId,
								)
								const { proposal } = recordExecutedAction(ctx.project, {
									workId: ctx.workId,
									sessionId: ctx.sessionId,
									actionKind: 'bible_write:outline',
									targetKind: 'work',
									targetId: ctx.workId,
									targetRevision: workRevision,
									title: '更新分卷大纲',
									summary: summaryText,
									change: {
										kind: 'text',
										before: outlineText(previousSkeleton, previousDigest),
										after: outlineText(skeleton, digest),
									},
								})
								return { workRevision, proposal }
							})
						},
					)

					return {
						content: [
							{
								type: 'text',
								text: `已保存分卷大纲，不要重写已保存的内容。\n${progress}`,
							},
						],
						details: {
							ok: true,
							changed: true,
							collection: 'outline',
							entryId: ctx.volumeId,
							scopeLevel: 'volume',
							workRevision,
							proposalId: proposal.proposalId,
							summaryText,
						},
					}
				}

				const collection = params.collection
				const rawEntry = params.entry
				const entryId = rawEntry.id
				if (typeof entryId !== 'string' || !ENTITY_ID_RE.test(entryId)) {
					const msg =
						'设定条目未保存：缺少有效编号，请使用小写字母、数字、下划线或连字符命名。'
					return errorResult<BibleWriteDetails>(`${msg} 请设置 entry.id。`, {
						ok: false,
						collection,
						errorMessage: msg,
					})
				}

				const [resolved, skeleton, digest] = await Promise.all([
					resolveInheritedBible(ctx.project, workScope),
					ctx.project.readOptional(projectFiles.skeleton(ctx.volumeId)),
					ctx.project.readOptional(projectFiles.digest(ctx.volumeId)),
				])
				const existing = getCollectionArray(resolved, collection).find(
					(item) => item.id === entryId,
				)
				const normalizedEntry = normalizeBibleEntryPayload(
					collection,
					rawEntry,
					existing,
				)
				const targetScope = buildScope(ctx, params.targetScope)
				signal?.throwIfAborted()
				const result = await applyManualBibleEdit(ctx.project, {
					collection,
					target: { volumeId: ctx.volumeId, workId: ctx.workId },
					entry: normalizedEntry,
					targetScope,
					actor: ctx.role,
					sessionId: ctx.sessionId,
					signal,
					skipUnchanged: true,
				} as Parameters<typeof applyManualBibleEdit>[1])

				const label = entryDisplayLabel(
					collection,
					result.entry,
					entryLabelResolvers(ctx, resolved),
				)
				const summaryText = result.changed
					? ((params.summary !== undefined
							? deps.resolveDisplayText(sanitizeCardText(params.summary))
							: undefined) ??
						`已在${SCOPE_LABELS[result.scope.level]}写入${COLLECTION_LABELS[collection]}条目「${label}」${result.staleAssetIds.length > 0 ? `，已标记 ${result.staleAssetIds.length} 项关联美术资产待刷新` : ''}。`)
					: `「${label}」已保存且内容完全相同，未重复写入。`
				const progress = describeBibleWriteProgress(
					resolved,
					isOutlineReady(ctx, skeleton, digest),
					existing ? undefined : collection,
				)
				if (!result.changed) {
					return {
						content: [
							{
								type: 'text',
								text: `已保存的${COLLECTION_LABELS[collection]}条目（${entryId}）内容完全相同，未重复写入；无需再提交。\n${progress}`,
							},
						],
						details: {
							ok: true,
							changed: false,
							collection,
							entryId: result.entry.id,
							scopeLevel: result.scope.level,
							workRevision: result.workRevision,
							staleAssetIds: [],
							summaryText,
						},
					}
				}
				signal?.throwIfAborted()
				const { proposal } = recordExecutedAction(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					actionKind: `bible_write:${collection}`,
					targetKind: 'bible',
					targetId: `${collection}:${result.entry.id}`,
					targetRevision: result.workRevision,
					title: `更新${COLLECTION_LABELS[collection]}设定`,
					summary: summaryText,
					change: {
						kind: 'text',
						before: result.previousEntry
							? entryDisplayLabel(
									collection,
									result.previousEntry,
									entryLabelResolvers(ctx, resolved),
								) +
								'：' +
								entrySummaryText(collection, result.previousEntry)
							: '',
						after:
							entryDisplayLabel(
								collection,
								result.entry,
								entryLabelResolvers(ctx, resolved),
							) +
							'：' +
							entrySummaryText(collection, result.entry),
					},
				})

				return {
					content: [
						{
							type: 'text',
							text: `已保存${COLLECTION_LABELS[collection]}条目「${label}」（${entryId}），无需再次提交。\n${progress}`,
						},
					],
					details: {
						ok: true,
						changed: true,
						collection,
						entryId: result.entry.id,
						scopeLevel: result.scope.level,
						workRevision: result.workRevision,
						staleAssetIds: result.staleAssetIds,
						proposalId: proposal.proposalId,
						summaryText,
					},
				}
			} catch (error) {
				const msg = translateBibleError(
					error,
					'写入设定集条目失败，请检查字段格式后重试。',
				)
				const validation =
					error instanceof BibleEntryValidationError ? error : undefined
				return errorResult<BibleWriteDetails>(
					validation
						? `${describeBibleValidation(validation, true)} ${params.collection} 的 entry 使用 ${BIBLE_WRITE_FIELDS[params.collection]}。`
						: msg,
					{
						ok: false,
						collection: params.collection,
						errorMessage: validation
							? describeBibleValidation(validation, false)
							: msg,
					},
				)
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'proposal',
					status: 'running',
					title: `写入${COLLECTION_LABELS[args.collection]}`,
					summary: '正在校验设定条目并写入工程…',
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'写入设定集失败',
					details?.errorMessage ?? '无法写入设定条目，请核对字段后重试。',
				)
			}
			const staleCount = details.staleAssetIds?.length ?? 0
			return {
				cardId: details.proposalId,
				kind: 'proposal',
				status: staleCount > 0 ? 'warning' : 'success',
				title: `${details.changed === false ? '未改动' : '已更新'}${COLLECTION_LABELS[details.collection]}`,
				summary: sanitizeCardText(details.summaryText ?? '设定条目已保存。'),
				fields: [
					{ label: '设定类别', value: COLLECTION_LABELS[details.collection] },
					...(details.scopeLevel
						? [{ label: '写入层级', value: SCOPE_LABELS[details.scopeLevel] }]
						: []),
					...(staleCount > 0
						? [{ label: '受影响美术资产', value: `${staleCount} 项已标记过期` }]
						: []),
				],
				...(staleCount > 0 ? { badges: ['关联资产待重绘'] } : {}),
			}
		},
	})
}

function outlineText(
	skeleton: VolumeSkeleton | undefined,
	digest: VolumeDigest | undefined,
) {
	return [
		skeleton?.overview,
		...(skeleton?.chapters.map((c) => c.progress) ?? []),
		digest?.summary,
	]
		.filter(Boolean)
		.join('\n')
}
