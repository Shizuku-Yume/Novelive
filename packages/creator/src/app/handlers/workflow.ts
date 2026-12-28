import { isDeepStrictEqual } from 'node:util'
import { projectFiles } from '@novelive/format/model'
import type { CommandInput } from '../../contract'
import {
	assertPresetDefinition,
	evaluateWorkflowPlan,
	presetCatalog,
	presetStepsByName,
	retireChangedReviews,
	saveCheckedPlan,
} from '../../crew'
import { openReviewRecovery } from '../../crew/workflow'
import {
	assetSessions,
	chapterDisplayLabel,
	type DomainProject,
	DomainProjectError,
	type WorkflowStep,
} from '../../domain'
import { chapterAssetIds } from '../../domain/board'
import { intent, productionDemand, resumePoints } from '../../domain/execution'
import { settleMovedPictures } from '../../domain/gates'
import { adaptationChapters } from '../../domain/outline'
import { resolveAssetAnchor } from '../../domain/sessions'
import {
	editableStep,
	normalizePlanInput,
	validateScope,
	withPresetDefaults,
} from '../../domain/settings'
import { readProjectedSteps } from './board'
import { toSessionSummaryDto, toWorkflowPlanDto } from './dto'
import { requireProductionReady } from './preflight'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export function refreshReview(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	if (retireChangedReviews(project, workId)) carryOn(ctx, project, workId)
}

/** 确认卡等着的图换过、过时了，或流程已经改过，就接着往下做，不再空等那张卡。 */
export function continueMovedPictures(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	if (settleMovedPictures(project, workId)) carryOn(ctx, project, workId)
	else refreshReview(ctx, project, workId)
}

function carryOn(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
) {
	const saved = intent(project, workId)
	if (saved.productionRequested) {
		const scheduler = ctx.ensureScheduler(workId, project)
		scheduler.queue.enqueue(workId, {
			front: true,
			autoStart: Boolean(ctx.deps.resolveModel),
		})
	}
}

function manualSteps(
	steps: WorkflowStep[],
	manual: CommandInput<'workflow.update'>['manualChecks'],
	plan: ReturnType<typeof evaluateWorkflowPlan>,
) {
	if (!manual) return steps
	for (const [stepId, flag, extra] of [
		['outline', manual.outline, { confirmIllustrations: manual.illustrations }],
		[
			'first_chapter_visual',
			manual.style,
			{ confirmCharacters: manual.characters },
		],
		['ch1_playtest', manual.firstChapter, {}],
	] as const) {
		let target = steps.find((s) => s.stepId === stepId)
		if (!target) {
			target = normalizePlanInput([editableStep(plan.stepMap[stepId])])[0]
			steps.push(target)
		}
		target.enabled = true
		target.gate = flag ? 'manual' : 'auto'
		target.options = { ...target.options, ...extra, autoAccept: !flag }
	}
	return steps
}
async function readCatalog(ctx: CrewHandlerContext) {
	return presetCatalog((await ctx.deps.readCrewConfig?.())?.workflowPresets)
}
function difference(
	plan: ReturnType<typeof evaluateWorkflowPlan>,
	catalog: ReturnType<typeof presetCatalog>,
) {
	const normalize = (s: ReturnType<typeof editableStep>) => {
		const step = normalizePlanInput([s])[0]
		const options = step.options ?? {}
		return {
			stepId: s.stepId,
			role: s.role,
			enabled: s.enabled,
			gate: step.gate,
			retries: step.maxRetries ?? 3,
			pauseAfter: options.pauseAfter === true,
			pauseNote: options.pauseNote ?? '',
			batchingMode: options.batchingMode ?? 'chapter_by_chapter',
			modelBinding: options.modelBinding ?? null,
			failurePolicy:
				options.failurePolicy ??
				(s.stepId === 'chapter_paint' ? 'use_placeholder' : 'stop_and_wait'),
			requirement: options.requirement ?? '',
			dependsOn: options.dependsOn ?? [],
			kind: options.kind ?? s.stepId,
			confirmIllustrations:
				options.confirmIllustrations ?? step.gate === 'manual',
			confirmCharacters: options.confirmCharacters ?? step.gate === 'manual',
		}
	}
	const actual = plan.steps.map((step) => normalize(editableStep(step)))
	const compare = (target: (typeof catalog)[number]) => {
		const expected = target.steps.map(normalize)
		const changed = new Set<string>()
		for (let i = 0; i < Math.max(actual.length, expected.length); i++)
			if (!isDeepStrictEqual(actual[i], expected[i]))
				changed.add(actual[i]?.stepId ?? expected[i].stepId)
		return [...changed]
	}
	const exact = catalog.find((p) => !compare(p).length)
	return {
		current: exact?.name,
		modified: !exact,
		differences: exact ? [] : compare(catalog[0]),
	}
}
function announcePlan(
	ctx: CrewHandlerContext,
	plan: ReturnType<typeof evaluateWorkflowPlan>,
) {
	ctx.publishWorkEvent(plan.workId, {
		type: 'crew.settingsChanged',
		payload: {
			workId: plan.workId,
			revision: plan.planRevision,
			planRevision: plan.planRevision,
			roles: [...new Set(plan.steps.map((s) => s.role))],
			changedFields: ['workflow'],
		},
	})
}
export const workflowHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'workflow',
		register(registry, ctx) {
			registry.register('workflow.presets.list', (input) =>
				ctx.runWrapped(async () => {
					const presets = await readCatalog(ctx)
					if (!input.workId) return { presets }
					const project = await ctx.openProjectForWork(input.workId)
					const plan = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId: project.store.getWork(input.workId)?.volumeId,
					})
					return { presets, ...difference(plan, presets) }
				}),
			)
			registry.register('workflow.presets.save', (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const plan = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId: project.store.getWork(input.workId)?.volumeId,
					})
					const name = input.name.trim()
					if (
						!name ||
						['default', 'full_auto', 'refined', 'custom'].includes(name)
					)
						throw {
							code: 'validation',
							message: '请指定不同于内置方案的预设名称。',
						}
					if (input.planRevision && plan.planRevision !== input.planRevision)
						throw { code: 'stale_revision', message: '当前计划已改变。' }
					const steps = input.steps ?? plan.steps.map(editableStep)
					assertPresetDefinition(steps)
					if (!ctx.deps.saveWorkflowPreset)
						throw { code: 'invalid_state', message: '当前没有预设存储。' }
					await ctx.deps.saveWorkflowPreset(name, steps)
					return { name, steps }
				}),
			)
			registry.register('workflow.get', async (input) =>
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
					const volumeId = input.volumeId ?? work.volumeId
					validateScope(project, input.workId, 'volume', volumeId)
					if (input.chapterId)
						validateScope(project, input.workId, 'chapter', input.chapterId)
					const chapter = input.chapterId
						? project.store.getChapter(input.workId, input.chapterId)
						: undefined
					const plan = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId,
						...(input.chapterId ? { chapterId: input.chapterId } : {}),
						...(chapter ? { chapterSeq: chapter.seq } : {}),
					})
					const named = difference(plan, await readCatalog(ctx))
					return {
						...toWorkflowPlanDto(
							project,
							input.workId,
							volumeId,
							plan,
							input.chapterId,
						),
						...(named.current ? { presetName: named.current } : {}),
						modified: named.modified,
					}
				}),
			)

			registry.register('workflow.update', async (input) =>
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
					const scopeId =
						input.scopeId ??
						(input.scopeKind === 'volume' ? work.volumeId : input.workId)
					const current = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId: work.volumeId,
						chapterId: input.scopeKind === 'chapter' ? scopeId : undefined,
					})
					const normalizedSteps = manualSteps(
						normalizePlanInput(input.steps),
						input.manualChecks,
						current,
					)
					for (const s of normalizedSteps)
						s.options = { ...s.options, explicitDuty: true }
					saveCheckedPlan(project, {
						workId: input.workId,
						scopeKind: input.scopeKind,
						scopeId,
						steps: normalizedSteps,
						updatedBy: 'user',
						planRevision: input.planRevision,
					})
					refreshReview(ctx, project, input.workId)
					const chapterId = input.scopeKind === 'chapter' ? scopeId : undefined
					const chapter = chapterId
						? project.store.getChapter(input.workId, chapterId)
						: undefined
					const plan = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId: work.volumeId,
						...(chapterId ? { chapterId } : {}),
						...(chapter ? { chapterSeq: chapter.seq } : {}),
					})
					announcePlan(ctx, plan)
					const named = difference(plan, await readCatalog(ctx))
					return {
						...toWorkflowPlanDto(
							project,
							input.workId,
							work.volumeId,
							plan,
							chapterId,
						),
						...(named.current ? { presetName: named.current } : {}),
						modified: named.modified,
					}
				}),
			)

			registry.register('workflow.applyPreset', async (input) =>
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
					const scopeKind = input.scopeKind ?? 'work'
					const scopeId =
						input.scopeId ??
						(scopeKind === 'volume' ? work.volumeId : input.workId)
					const config = await ctx.deps.readCrewConfig?.()
					const chapterId = scopeKind === 'chapter' ? scopeId : undefined
					const firstChapter =
						chapterId &&
						adaptationChapters(project, input.workId)[0]?.chapterId ===
							chapterId
					const steps = presetStepsByName(
						input.preset,
						config?.workflowPresets,
						input.batchingMode,
					)
						.filter(
							(step) =>
								!chapterId ||
								step.stepId.startsWith('chapter_') ||
								step.options?.kind === 'custom_check' ||
								(firstChapter && step.stepId === 'ch1_playtest'),
						)
						.map(withPresetDefaults)
					saveCheckedPlan(project, {
						workId: input.workId,
						scopeKind,
						scopeId,
						steps,
						updatedBy: 'user',
						planRevision: input.planRevision,
					})
					refreshReview(ctx, project, input.workId)
					const plan = evaluateWorkflowPlan(project, {
						workId: input.workId,
						volumeId: work.volumeId,
						...(chapterId ? { chapterId } : {}),
					})
					announcePlan(ctx, plan)
					const named = difference(plan, await readCatalog(ctx))
					return {
						...toWorkflowPlanDto(
							project,
							input.workId,
							work.volumeId,
							plan,
							chapterId,
						),
						...(named.current ? { presetName: named.current } : {}),
						modified: named.modified,
					}
				}),
			)

			registry.register('workflow.chapter.retry', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const chapter = project.store.getChapter(
						input.workId,
						input.chapterId,
					)
					if (!chapter) {
						throw new DomainProjectError(
							'not_found',
							`找不到${chapterDisplayLabel(project, input.workId, input.chapterId)}`,
							input.chapterId,
						)
					}
					if (
						!adaptationChapters(project, input.workId).some(
							(c) => c.chapterId === input.chapterId,
						)
					)
						throw new DomainProjectError(
							'conflict',
							'只作参考的章节不参与制作。',
						)
					if (input.startProduction !== false)
						await requireProductionReady(ctx, project, {
							workId: input.workId,
							chapterId: input.chapterId,
						})
					let queued = false
					if (input.startProduction !== false) {
						const scheduler = ctx.ensureScheduler(input.workId, project)
						await ctx.deps.resumeImageQuota?.()
						const saved = intent(project, input.workId)
						const original =
							resumePoints(project, input.workId).some(
								(ref) => ref.chapterId === input.chapterId,
							) || openReviewRecovery(project, input.workId, input.chapterId)
						if (original) {
							if (!saved.manualStop && ctx.deps.resolveModel)
								queued = await scheduler.resumeWork(
									input.workId,
									input.chapterId,
								)
						} else if (!chapter.published) {
							scheduler.enqueueWork(input.workId, {
								autoStart: Boolean(ctx.deps.resolveModel),
								demand: {
									...productionDemand(input.workId, input.chapterId),
									kind: 'repair',
									targetId: input.chapterId,
									inputRef: {
										chapterId: input.chapterId,
										inputChapterRevision: chapter.revision,
										upstreamResultRefs: [],
									},
								},
							})
							queued = !saved.manualStop
						}
					}
					return {
						workId: input.workId,
						chapterId: input.chapterId,
						status: chapter.status,
						queued,
					}
				}),
			)

			registry.register('workflow.chapter.chain', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const chapter = project.store.getChapter(
						input.workId,
						input.chapterId,
					)
					if (!chapter) {
						throw new DomainProjectError(
							'not_found',
							`找不到${chapterDisplayLabel(project, input.workId, input.chapterId)}`,
							input.chapterId,
						)
					}
					const writerSession = project.store.findSessionByAnchor(
						input.workId,
						'writer',
						'chapter',
						input.chapterId,
					)
					const reviewerSession = project.store.findSessionByAnchor(
						input.workId,
						'reviewer',
						'chapter',
						input.chapterId,
					)
					const directorSession = project.store.findSessionByAnchor(
						input.workId,
						'director',
						'chapter',
						input.chapterId,
					)
					const chapterAssets = chapterAssetIds(
						project,
						input.workId,
						input.chapterId,
					).flatMap((id) => {
						const asset = project.store.getAsset(input.workId, id)
						return asset ? [asset] : []
					})
					const steps = readProjectedSteps(project, chapter)
					const doc = await project.readOptional(projectFiles.chapter(chapter))
					const scenes = (doc?.sceneIds ?? []).map((sceneId) => ({
						sceneId,
						assetIds: project.database
							.prepare(
								'SELECT DISTINCT asset_id FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? AND scene_id=? ORDER BY asset_id',
							)
							.all(input.workId, input.chapterId, sceneId)
							.map((row) => String(row.asset_id)),
					}))
					const assetEntries = chapterAssets.map((asset) => {
						const { anchorKind, anchorId } = resolveAssetAnchor(
							input.workId,
							asset,
						)
						const { painter, art_supervisor: supervisor } = assetSessions(
							project,
							input.workId,
							asset.assetId,
							anchorKind,
							anchorId,
						)
						return {
							assetId: asset.assetId,
							kind: asset.kind,
							status: asset.status,
							painter: painter ? toSessionSummaryDto(project, painter) : null,
							artSupervisor: supervisor
								? toSessionSummaryDto(project, supervisor)
								: null,
						}
					})
					return {
						workId: input.workId,
						chapterId: input.chapterId,
						writer: writerSession
							? toSessionSummaryDto(project, writerSession)
							: null,
						reviewer: reviewerSession
							? toSessionSummaryDto(project, reviewerSession)
							: null,
						director: directorSession
							? toSessionSummaryDto(project, directorSession)
							: null,
						assets: assetEntries,
						steps,
						scenes,
						resumeRefs: steps.flatMap((s) =>
							s.resumeRef ? [s.resumeRef] : [],
						),
					}
				}),
			)
		},
	}
