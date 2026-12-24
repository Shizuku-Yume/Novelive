import { isDeepStrictEqual } from 'node:util'
import {
	arr,
	map,
	obj,
	oneOf,
	opt,
	str,
	unknown,
} from '@earendil-works/pi-schema'
import {
	type Character,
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
	assetUses,
	BibleEntryValidationError,
	resolveInheritedBible,
} from '../../../domain/bible'
import {
	BIBLE_WRITE_DESCRIPTION,
	BIBLE_WRITE_FIELDS,
	COLLECTION_LABELS,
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
	entryId,
	findEntry,
	getCollectionArray,
	normalizeBibleEntryPayload,
	outlineGap,
} from './helpers'
import { entryChange, entryDisplayLabel, entryLabelResolvers } from './labels'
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
	entry: opt(map(unknown())),
	entries: opt(arr(map(unknown()), { minItems: 1 })),
	targetScope: opt(oneOf(['work', 'volume', 'series'])),
	summary: opt(str()),
})

/** 删掉的造型还有立绘在台上时提醒：换衣服要沿用原编号，否则场次里仍是旧的一套。 */
function retiredLooks(
	{ project, workId }: Pick<BibleToolsContext, 'project' | 'workId'>,
	before: unknown,
	after: unknown,
) {
	const looks = (entry: unknown) => {
		const { id, costumes } = (entry ?? {}) as Partial<Character>
		return (costumes ?? []).map((c) => `${id}/${c.id}/`)
	}
	const kept = new Set(looks(after))
	const inUse = looks(before).filter(
		(look) =>
			!kept.has(look) &&
			project.store
				.listAssets(workId)
				.some(
					(a) =>
						a.assetId.startsWith(look) &&
						assetUses(project, workId, a.assetId).length,
				),
	)
	return inUse.length
		? `\n注意：场次里还在用原来的造型 ${inUse.map((look) => look.split('/')[1]).join('、')}。只是改样子，就把说明写回原编号再重画；真要换成另一套，还得让导演重排用到它的章节。`
		: ''
}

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
			const { collection } = params
			const reject = (errorMessage: string, hint = '') =>
				errorResult<BibleWriteDetails>(errorMessage + hint, {
					ok: false,
					collection,
					errorMessage,
				})
			if (ctx.role !== 'archivist' && ctx.role !== 'producer') {
				return reject(
					'仅资料员（archivist）或制片人（producer）可写入或修改设定集，当前角色无权执行此操作。',
				)
			}

			const entries = params.entries ?? (params.entry ? [params.entry] : [])
			if (
				!entries.length ||
				(params.entries && (params.entry || collection === 'outline'))
			) {
				return reject(
					'请提交单条设定或同类设定列表，分卷大纲只能单条写入。',
					' entry 与 entries 二选一。',
				)
			}

			try {
				if (collection === 'outline') {
					const raw = entries[0]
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
							chapters: mergeChapters(ctx, previousSkeleton, raw.chapters),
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
						outlineGap(ctx, skeleton, digest),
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

				const targetScope = buildScope(ctx, params.targetScope)
				const save = async (rawEntry: Record<string, unknown>) => {
					const key = [
						rawEntry.id,
						rawEntry.name,
						rawEntry.original,
						rawEntry.event,
						rawEntry.description,
					].find((v): v is string => typeof v === 'string' && !!v.trim())
					if (!key) return { error: '设定条目未保存：内容为空。' }
					const resolved = await resolveInheritedBible(ctx.project, workScope)
					const existing = findEntry(
						getCollectionArray(resolved, collection),
						key,
					)
					const entry = { ...rawEntry, id: existing?.id ?? entryId(key) }
					if (collection === 'relation') {
						const ends = (['from', 'to'] as const).map((end) => {
							const value = rawEntry[end] ?? existing?.[end as never]
							return typeof value === 'string'
								? findEntry(resolved.character, value)?.id
								: undefined
						})
						const [from, to] = ends
						if (!from || !to || from === to)
							return {
								error:
									'关系未保存：两端必须是两个已保存的角色。对方还没有角色条目时，先建角色再写关系。',
							}
						Object.assign(entry, { from, to })
					}
					signal?.throwIfAborted()
					const result = await applyManualBibleEdit(ctx.project, {
						collection,
						target: { volumeId: ctx.volumeId, workId: ctx.workId },
						entry: normalizeBibleEntryPayload(collection, entry, existing),
						targetScope,
						actor: ctx.role,
						sessionId: ctx.sessionId,
						signal,
						skipUnchanged: true,
					} as Parameters<typeof applyManualBibleEdit>[1])
					return { result, existing, resolved }
				}

				if (params.entries) {
					const items: NonNullable<BibleWriteDetails['items']> = []
					const stale = new Set<string>()
					const lines: string[] = []
					let changed = 0
					let workRevision: number | undefined
					for (const [index, entry] of entries.entries()) {
						signal?.throwIfAborted()
						const given = typeof entry.id === 'string' ? entry.id : undefined
						const position = `第${index + 1}项 ${given ?? ''}`
						try {
							const { result, error } = await save(entry)
							if (!result) {
								items.push({ entryId: given, ok: false, errorMessage: error })
								lines.push(`${position}：${error}`)
								continue
							}
							const { changed: saved, staleAssetIds } = result
							workRevision = result.workRevision
							if (saved) changed++
							for (const id of staleAssetIds) stale.add(id)
							const { id } = result.entry
							items.push({
								entryId: id,
								ok: true,
								changed: saved,
								workRevision,
							})
							lines.push(
								`${position}：${saved ? '已保存' : '未改动'}${id === given ? '' : `，编号 ${id}`}`,
							)
						} catch (error) {
							signal?.throwIfAborted()
							const validation = error instanceof BibleEntryValidationError
							const errorMessage = validation
								? describeBibleValidation(error, false)
								: translateBibleError(error, '写入设定集条目失败。')
							items.push({ entryId: given, ok: false, errorMessage })
							lines.push(
								`${position}：${validation ? describeBibleValidation(error, true) : errorMessage}`,
							)
						}
					}
					const failed = items.filter((item) => !item.ok).length
					const summaryText = `${COLLECTION_LABELS[collection]}：更新 ${changed} 条，未改动 ${items.length - changed - failed} 条，失败 ${failed} 条。`
					if (failed)
						lines.push('仅修正并补交失败项，不要重复提交已保存的条目。')
					const text = lines.join('\n')
					if (workRevision === undefined) {
						return errorResult<BibleWriteDetails>(text, {
							ok: false,
							collection,
							items,
							errorMessage: summaryText,
						})
					}
					const proposalId = changed
						? recordExecutedAction(ctx.project, {
								workId: ctx.workId,
								sessionId: ctx.sessionId,
								actionKind: `bible_write:${collection}`,
								targetKind: 'work',
								targetId: ctx.workId,
								targetRevision: workRevision,
								title: `改设定 · ${COLLECTION_LABELS[collection]}`,
								summary: summaryText,
								change: { kind: 'text', before: null, after: summaryText },
							}).proposal.proposalId
						: undefined
					const details = {
						ok: true,
						collection,
						items,
						changed: changed > 0,
						scopeLevel: targetScope.level,
						workRevision,
						staleAssetIds: [...stale],
						proposalId,
						summaryText,
					}
					return { content: [{ type: 'text', text }], details }
				}

				const [skeleton, digest] = await Promise.all([
					ctx.project.readOptional(projectFiles.skeleton(ctx.volumeId)),
					ctx.project.readOptional(projectFiles.digest(ctx.volumeId)),
				])
				const { result, existing, resolved, error } = await save(entries[0])
				if (!result) return reject(error)
				const label = entryDisplayLabel(
					collection,
					result.entry,
					entryLabelResolvers(ctx, resolved),
				)
				const summaryText = result.changed
					? ((params.summary !== undefined
							? deps.resolveDisplayText(sanitizeCardText(params.summary))
							: undefined) ??
						`${existing ? '已更新' : '已添加'}${COLLECTION_LABELS[collection]}「${label}」。${result.staleAssetIds.length > 0 ? `${result.staleAssetIds.length} 张用到它的图已过时，可以重画。` : ''}`)
					: `「${label}」已保存且内容完全相同，未重复写入。`
				const progress = describeBibleWriteProgress(
					resolved,
					outlineGap(ctx, skeleton, digest),
					existing ? undefined : collection,
				)
				if (!result.changed) {
					return {
						content: [
							{
								type: 'text',
								text: `已保存的${COLLECTION_LABELS[collection]}条目（${result.entry.id}）内容完全相同，未重复写入；无需再提交。\n${progress}`,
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
				const replaced = retiredLooks(ctx, result.previousEntry, result.entry)
				const change = entryChange(label, result.previousEntry, result.entry)
				const { proposal } = recordExecutedAction(ctx.project, {
					workId: ctx.workId,
					sessionId: ctx.sessionId,
					actionKind: `bible_write:${collection}`,
					targetKind: 'bible',
					targetId: `${collection}:${result.entry.id}`,
					targetRevision: result.workRevision,
					title: `更新${COLLECTION_LABELS[collection]}设定`,
					summary: summaryText,
					change,
				})

				return {
					content: [
						{
							type: 'text',
							text: `已保存${COLLECTION_LABELS[collection]}条目「${label}」（${result.entry.id}），无需再次提交。\n${
								ctx.role === 'archivist'
									? progress
									: `实际改动：\n原：${change.before || '（无）'}\n现：${change.after}${replaced}`
							}`,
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
				status:
					staleCount > 0 || details.items?.some((item) => !item.ok)
						? 'warning'
						: 'success',
				title: `${details.changed === false ? '未改动' : '已更新'}${COLLECTION_LABELS[details.collection]}`,
				summary: sanitizeCardText(details.summaryText ?? '设定条目已保存。'),
			}
		},
	})
}

/** 长卷分批写大纲：这次没提到的章沿用已写的，按目录顺序排。 */
function mergeChapters(
	ctx: BibleToolsContext,
	previous: VolumeSkeleton | undefined,
	chapters: unknown,
): VolumeSkeleton['chapters'] {
	const saved = previous?.chapters ?? []
	if (!Array.isArray(chapters)) return saved
	const incoming = chapters as VolumeSkeleton['chapters']
	const order = new Map(
		ctx.project.store
			.listChapters(ctx.workId)
			.map(({ chapterId }, i) => [chapterId, i]),
	)
	const given = new Set(incoming.map(({ chapterId }) => chapterId))
	return [
		...saved.filter((c) => order.has(c.chapterId) && !given.has(c.chapterId)),
		...incoming,
	].sort(
		(a, b) =>
			(order.get(a.chapterId) ?? order.size) -
			(order.get(b.chapterId) ?? order.size),
	)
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
