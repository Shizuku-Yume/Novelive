import { projectFiles } from '@novelive/format/model'
import type {
	CommandInput,
	CommandOutput,
	FailureBinding,
} from '../../contract'
import type { DomainProject } from '../../domain'
import {
	type AssetCandidate,
	type AssetCandidateGroup,
	type AssetReference,
	abandonAssetCandidateTarget,
	adoptFormalAssetCandidate,
	assetUses,
	biblePage,
	candidateGroupPage,
	candidateNumbers,
	candidatePage,
	claimFailure,
	DomainProjectError,
	type FormalAssetWriteResult,
	getAssetCandidateGroup,
	getAttempt,
	listAssetReferences,
	rejectCandidateByUser,
	relatedPeople,
	replaceAssetWithLocalUpload,
	selectedResolution,
	setCostumeFacing,
	uploadAssetReference,
	validateFailure,
	withAssetWriteLock,
	workAssetLabel,
} from '../../domain'
import { bibleCitations } from '../../domain/source'
import { receipt, refreshAssetPublications } from './assets'
import { toBibleAssetDto } from './dto'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'
import { continueMovedPictures } from './workflow'

async function referenceDto(
	ctx: CrewHandlerContext,
	project: DomainProject,
	reference: AssetReference,
) {
	const cachePath = await ctx.copyProjectImageToCache(
		project,
		reference.filePath,
	)
	return {
		referenceId: reference.referenceId,
		filename: reference.filename,
		...(reference.referenceKind
			? { referenceKind: reference.referenceKind }
			: {}),
		...(reference.note ? { note: reference.note } : {}),
		...(cachePath ? { cachePath } : {}),
	}
}

async function candidateDto(
	ctx: CrewHandlerContext,
	project: DomainProject,
	candidate: AssetCandidate,
	numbers: Map<string, number>,
) {
	const cachePath = await ctx.copyProjectImageToCache(
		project,
		candidate.filePath,
	)
	return {
		candidateId: candidate.candidateId,
		targetRevision: candidate.targetRevision,
		baseRef: candidate.baseRef,
		styleRef: candidate.styleRef,
		state: candidate.state,
		number: numbers.get(candidate.candidateId) as number,
		...(candidate.inspectionSummary
			? { reason: candidate.inspectionSummary }
			: {}),
		...(cachePath ? { cachePath } : {}),
	}
}

async function groupDto(
	ctx: CrewHandlerContext,
	project: DomainProject,
	group: AssetCandidateGroup,
) {
	return {
		...group,
		targets: await Promise.all(
			group.targets.map(async (target) => {
				const numbers = candidateNumbers(project, group.workId, target.assetId)
				return {
					...target,
					candidates: await Promise.all(
						target.candidates.map((candidate) =>
							candidateDto(ctx, project, candidate, numbers),
						),
					),
				}
			}),
		),
	}
}

// 捕获的失败身份不能由同图最新事项代替。先读既有回执；真正提交时再和文件登记一起认领。
class AlreadyChosen extends Error {}
async function formalWrite(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<
		'bibleAssets.replaceUpload' | 'bibleAssets.adoptCandidate'
	>,
	reason: 'uploaded' | 'adopted',
	write: (guard: {
		beforeRecord: () => { itemId: string; attemptId: string } | undefined
	}) => Promise<FormalAssetWriteResult>,
) {
	const {
		workId,
		assetId,
		itemId,
		failedAttemptId,
		expectedRevision,
		targetRevision,
	} = input
	let binding: FailureBinding | undefined
	if (
		itemId !== undefined ||
		failedAttemptId !== undefined ||
		expectedRevision !== undefined
	) {
		if (!itemId || !failedAttemptId || expectedRevision !== targetRevision)
			throw new DomainProjectError(
				'conflict',
				'请核对这次失败对应的素材和修订。',
			)
		binding = { workId, assetId, itemId, failedAttemptId, expectedRevision }
	} else {
		// 直接采用或上传就是用户对这张图开放失败事项的处理，一并结案；已在按先前选择重画时不能覆盖。
		const open = project.database
			.prepare(
				`SELECT item_id, failed_attempt_id, status FROM crew_item WHERE work_id=? AND source_kind='asset_failure' AND status IN ('open','in_progress') AND json_extract(target_ref,'$.id')=?`,
			)
			.get(workId, assetId)
		if (open?.status === 'in_progress')
			throw new DomainProjectError(
				'conflict',
				'这张图正在按先前的选择重画，请等它完成后再处理。',
			)
		if (open)
			binding = {
				workId,
				assetId,
				itemId: String(open.item_id),
				failedAttemptId: String(open.failed_attempt_id),
				expectedRevision: targetRevision,
			}
	}
	async function submit() {
		if (binding) {
			const selected = selectedResolution(project, binding)
			if (selected)
				return { output: { receipt: receipt(project, binding, selected) } }
		}
		if (binding) validateFailure(project, binding)
		let result: FormalAssetWriteResult
		try {
			result = await write({
				beforeRecord() {
					if (!binding) return
					if (selectedResolution(project, binding)) throw new AlreadyChosen()
					claimFailure(
						project,
						binding,
						reason === 'uploaded' ? 'upload' : 'candidate',
					)
					return { itemId: binding.itemId, attemptId: binding.failedAttemptId }
				},
			})
		} catch (error) {
			if (error instanceof AlreadyChosen && binding)
				return { output: { receipt: receipt(project, binding) } }
			throw error
		}
		const { written, publication } = await finishFormalWrite(
			ctx,
			project,
			result,
			reason,
			binding,
		)
		return {
			output: binding
				? { ...written, receipt: receipt(project, binding) }
				: written,
			publication,
		}
	}
	return binding
		? project.locks.withLock(
				`failure:${workId}:${binding.failedAttemptId}`,
				submit,
			)
		: submit()
}
export async function adoptCandidate(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<'bibleAssets.adoptCandidate'>,
	pendingOnly = false,
) {
	const work = project.store.getWork(input.workId)
	if (!work)
		throw new DomainProjectError('not_found', '找不到作品', input.workId)
	return formalWrite(ctx, project, input, 'adopted', (guard) =>
		adoptFormalAssetCandidate(project, {
			...guard,
			...input,
			volumeId: work.volumeId,
			actor: 'user',
			anyStyle: true,
			pendingOnly,
		}),
	)
}

async function finishFormalWrite(
	ctx: CrewHandlerContext,
	project: DomainProject,
	result: FormalAssetWriteResult,
	reason: 'uploaded' | 'adopted',
	binding?: FailureBinding,
) {
	const asset = await toBibleAssetDto(ctx, project, result.asset)
	const refreshed = await refreshAssetPublications(
		ctx,
		project,
		asset.workId,
		asset.assetId,
	)
	const { affectedChapterIds: chapterIds } = refreshed
	if (result.claimedFailure) {
		const { itemId, attemptId } = result.claimedFailure
		const attempt = getAttempt(project, asset.workId, attemptId)
		project.database
			.prepare(
				'UPDATE asset_resolution SET result_ref=? WHERE failed_attempt_id=?',
			)
			.run(
				JSON.stringify({
					...refreshed,
					expectedRevision: binding?.expectedRevision,
				}),
				attemptId,
			)
		ctx.publishWorkEvent(asset.workId, {
			type: 'workflow.assetChanged',
			payload: {
				workId: asset.workId,
				assetId: asset.assetId,
				itemId,
				attemptId,
				taskId: attempt.taskId,
				status: attempt.status,
				affectedChapterIds: chapterIds,
			},
		})
	}
	ctx.publishWorkEvent(asset.workId, {
		type: 'asset.changed',
		payload: {
			workId: asset.workId,
			assetId: asset.assetId,
			revision: result.revision,
			kind: asset.kind,
			activeRef: result.currentContent,
			chapterIds,
			reason,
			...(asset.cachePath ? { cachePath: asset.cachePath } : {}),
		},
	})
	continueMovedPictures(ctx, project, asset.workId)
	return {
		written: {
			asset,
			currentContent: result.currentContent,
			staleDependentAssetIds: result.staleDependentAssetIds,
		},
		publication: {
			affected: chapterIds.length,
			updated: refreshed.updatedChapterCount,
			missingRefs: refreshed.missingRefs,
		},
	}
}

async function listPage(
	ctx: CrewHandlerContext,
	project: DomainProject,
	input: CommandInput<'bibleAssets.list'>,
): Promise<CommandOutput<'bibleAssets.list'>> {
	const {
		work,
		volume,
		resolved,
		assets: page,
		registry,
		registryProvenance,
		nextCursor,
	} = biblePage(project, input)
	const { provenance, ...bible } = resolved
	const assets = await Promise.all(
		page.map(async ({ asset, pendingCount }) => ({
			...(await toBibleAssetDto(
				ctx,
				project,
				asset,
				registryProvenance[asset.assetId] ?? asset.scopeLevel,
			)),
			pendingCount,
			...(['stale', 'needs_attention', 'placeholder'].includes(asset.status)
				? { exception: asset.status }
				: {}),
		})),
	)
	const conflicts = Object.entries(bible).flatMap(([domain, entries]) =>
		entries.flatMap((entry) =>
			entry.conflict ? [{ domain, id: entry.id, reason: entry.conflict }] : [],
		),
	)
	const skeleton =
		input.domain === 'world'
			? await project.readOptional(projectFiles.skeleton(volume))
			: undefined
	const cutoff = input.throughChapterId
		? project.store.getChapter(input.workId, input.throughChapterId)?.seq
		: undefined
	const outline = skeleton
		? {
				overview: cutoff ? '' : skeleton.overview,
				chapters: skeleton.chapters.filter(
					(c) =>
						!cutoff ||
						(project.store.getChapter(input.workId, c.chapterId)?.seq ??
							Infinity) <= cutoff,
				),
			}
		: undefined
	return {
		workId: input.workId,
		volumeId: volume,
		bible,
		provenance,
		citations: bibleCitations(bible, work.revision),
		conflicts,
		registry,
		registryProvenance,
		assets,
		nextCursor,
		...(outline ? { outline } : {}),
	}
}
export const bibleAssetsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'bibleAssets',
		register(registry, ctx) {
			registry.register('bibleAssets.setCostumeFacing', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const result = await setCostumeFacing(project, input)
					if (result.changed)
						ctx.publishWorkEvent(input.workId, {
							type: 'bible.changed',
							payload: {
								workId: input.workId,
								volumeId: input.volumeId,
								reason: 'asset',
							},
						})
					return result
				}),
			)
			registry.register('bibleAssets.list', async (input) =>
				ctx.runWrapped(async () =>
					listPage(ctx, await ctx.openProjectForWork(input.workId), input),
				),
			)
			registry.register('bibleAssets.candidates', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const { workId, groupId, assetId } = input
					const { candidates, nextCursor } = candidatePage(project, input)
					const numbers = candidateNumbers(project, workId, assetId)
					return {
						workId,
						assetId,
						groupId,
						nextCursor,
						candidates: await Promise.all(
							candidates.map((c) => candidateDto(ctx, project, c, numbers)),
						),
					}
				}),
			)
			registry.register('bibleAssets.get', async (input) =>
				ctx.runWrapped(async () => {
					const {
						workId,
						assetId,
						objectId,
						limit = 20,
						cursor,
						throughChapterId,
					} = input
					const project = await ctx.openProjectForWork(workId)
					const asset = assetId
						? project.store.getAsset(workId, assetId)
						: undefined
					if (assetId && !asset)
						throw new DomainProjectError(
							'not_found',
							`找不到美术资产「${workAssetLabel(project, workId, assetId)}」`,
						)
					const id = objectId ?? asset?.assetId.split('/')[0]
					if (id === undefined)
						throw new DomainProjectError('not_found', '请选择设定对象。')
					const uses = assetId
						? assetUses(project, workId, assetId, throughChapterId)
						: []
					if (throughChapterId && asset && !uses.length)
						throw new DomainProjectError('not_found', '当前阅读范围没有该图。')
					const details = await listPage(ctx, project, {
						workId,
						volumeId: input.volumeId,
						throughChapterId,
						domain: input.domain,
						objectId: id,
					})
					if (
						!asset &&
						!Object.values(details.bible).some((entries) => entries.length)
					)
						throw new DomainProjectError(
							'not_found',
							'当前阅读范围没有该设定。',
						)
					const groups = assetId
						? candidateGroupPage(
								project,
								workId,
								assetId,
								cursor ?? '',
								limit + 1,
							)
						: []
					const more = groups.length > limit
					if (more) groups.pop()
					const candidateGroupIds = groups.map((g) => String(g.group_id))
					const variants = assetId
						? project.store
								.listAssets(workId, { baseAssetId: assetId })
								.filter(
									(a) =>
										!throughChapterId ||
										assetUses(project, workId, a.assetId, throughChapterId)
											.length,
								)
						: []
					return {
						asset: asset ? await toBibleAssetDto(ctx, project, asset) : null,
						candidateGroupIds,
						nextCursor: more ? candidateGroupIds[limit - 1] : null,
						uses,
						variants: await Promise.all(
							variants.map((variant) => toBibleAssetDto(ctx, project, variant)),
						),
						references: assetId
							? await Promise.all(
									listAssetReferences(project, workId, assetId).map((r) =>
										referenceDto(ctx, project, r),
									),
								)
							: [],
						relations: relatedPeople(project, input, id),
						...(Object.values(details.bible).some((entries) => entries.length)
							? { details }
							: {}),
					}
				}),
			)
			registry.register('bibleAssets.replaceUpload', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const work = project.store.getWork(input.workId)
					if (!work) {
						throw new DomainProjectError(
							'not_found',
							'找不到作品',
							input.workId,
						)
					}
					const existing = project.store.getAsset(input.workId, input.assetId)
					const kind = existing?.kind ?? input.kind
					if (!kind)
						throw new DomainProjectError(
							'invalid_document',
							'新素材需要指定素材类型。',
						)
					const imageData = Buffer.from(input.dataBase64, 'base64')
					const { output } = await formalWrite(
						ctx,
						project,
						input,
						'uploaded',
						(guard) =>
							replaceAssetWithLocalUpload(project, {
								...guard,
								anchorId: input.anchorId,
								workId: input.workId,
								volumeId: work.volumeId,
								assetId: input.assetId,
								kind,
								targetRevision: input.targetRevision,
								imageData,
								actor: 'user',
								...(input.note ? { note: input.note } : {}),
							}),
					)
					return output
				}),
			)

			registry.register('bibleAssets.uploadReference', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const work = project.store.getWork(input.workId)
					if (!work)
						throw new DomainProjectError(
							'not_found',
							'找不到作品',
							input.workId,
						)
					const reference = await uploadAssetReference(project, {
						workId: input.workId,
						volumeId: work.volumeId,
						assetId: input.assetId,
						filename: input.filename,
						referenceKind: input.referenceKind,
						note: input.note,
						targetRevision: input.targetRevision,
						imageData: Buffer.from(input.dataBase64, 'base64'),
					})
					return { reference: await referenceDto(ctx, project, reference) }
				}),
			)

			registry.register('bibleAssets.listReferences', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					return {
						references: await Promise.all(
							listAssetReferences(project, input.workId, input.assetId).map(
								(ref) => referenceDto(ctx, project, ref),
							),
						),
					}
				}),
			)

			registry.register('bibleAssets.candidateGroup', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					return groupDto(
						ctx,
						project,
						getAssetCandidateGroup(project, input.workId, input.groupId),
					)
				}),
			)

			registry.register('bibleAssets.abandonCandidate', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const group = await abandonAssetCandidateTarget(
						project,
						input.workId,
						input.groupId,
						input.assetId,
					)
					ctx.publishWorkEvent(input.workId, {
						type: 'bible.changed',
						payload: { workId: input.workId, reason: 'asset' },
					})
					return groupDto(ctx, project, group)
				}),
			)

			registry.register('bibleAssets.rejectCandidate', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const candidate = await withAssetWriteLock(
						project,
						input.workId,
						input.assetId,
						() => rejectCandidateByUser(project, input),
					)
					ctx.publishWorkEvent(input.workId, {
						type: 'bible.changed',
						payload: { workId: input.workId, reason: 'asset' },
					})
					continueMovedPictures(ctx, project, input.workId)
					return candidateDto(
						ctx,
						project,
						candidate,
						candidateNumbers(project, input.workId, input.assetId),
					)
				}),
			)

			registry.register('bibleAssets.adoptCandidate', async (input) =>
				ctx.runWrapped(async () => {
					const { output } = await adoptCandidate(
						ctx,
						await ctx.openProjectForWork(input.workId),
						input,
					)
					return output
				}),
			)
		},
	}
