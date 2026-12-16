import {
	persistUiCard,
	sanitizeCardText,
	type UiCard,
} from '../../../agent-runtime'
import type { ContentRef, ObjectRef } from '../../../contract/refs'
import {
	listAssetCandidates,
	primaryStyle,
	volumeDisplayLabel,
} from '../../../domain/assets'
import {
	currentGate,
	ensureGate,
	type Gate,
	type GateIssuer,
	gateParts,
	illustrationSources,
	initialOutfits,
	latestGates,
	offerResult,
	outfitOwner,
	type ReviewResult,
	screenIllustrations,
	supersedeGate,
	syncGate,
} from '../../../domain/gates'
import { adaptationChapters, outlineRevision } from '../../../domain/outline'
import {
	type AssetRecord,
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../../domain/project'
import { currentPublicationId } from '../../../domain/publication'
import { findOrCreateProducerSession } from '../../tools'
import { defaultAssetFilePath } from '../asset-pool/shared'
import {
	buildGateLabel,
	buildGateSummary,
	type EffectiveWorkflowPlan,
	evaluateWorkflowPlan,
	shouldPauseAfterStep,
} from '../plan'
import { assertHonestProvenance, PROVENANCE_BADGES } from '../provenance'
import type { WorkRunOutcome } from '../queue'
import type { SchedulerEvent } from '../steps/types'
import { manualChecks, revisionOf } from './policy'

type ReviewContext = {
	project: DomainProject
	emit: (event: SchedulerEvent) => void
}
function resultForVisual(
	project: DomainProject,
	asset: AssetRecord,
	plan: EffectiveWorkflowPlan,
	styleRef?: ContentRef,
): ReviewResult {
	const style = asset.kind === 'style'
	const policy = manualChecks(plan)
	const inspect = plan.stepMap.chapter_inspect.enabled
	const candidates = listAssetCandidates(
		project,
		asset.workId,
		asset.assetId,
	).filter(
		(c) =>
			c.state === 'pending' &&
			c.targetRevision === asset.revision &&
			(!inspect || Boolean(c.inspectionSummary)) &&
			(style || c.styleRef?.contentId === styleRef?.contentId),
	)
	const current = asset.currentContent
	const captured = asset.metadata.styleRef as ContentRef | undefined
	const manual = style ? policy.style : policy.characters
	const ready =
		(manual && candidates.length > 0) ||
		(asset.status === 'drawn' &&
			Boolean(current) &&
			(style || captured?.contentId === styleRef?.contentId))
	const { characterId, outfitId } = outfitOwner(asset)
	if (!style && (!characterId || !outfitId))
		throw new DomainProjectError(
			'invalid_document',
			'待审立绘缺少角色或造型归属。',
		)
	return {
		kind: style ? 'style' : 'outfit',
		manual,
		label: style ? '首章视觉与画风定调' : '主要角色造型',
		summary: style
			? '画师已交付画风样张，请核对并确认本作画风。'
			: '画师已交付本造型的立绘，请选择定稿。',
		target: {
			kind: 'asset',
			id: asset.assetId,
			assetId: asset.assetId,
			revision: asset.revision,
			...(current ? { contentRef: current } : {}),
		},
		...(style ? {} : { characterId, outfitId, styleRef }),
		inspection: !inspect
			? 'skipped'
			: ready
				? 'passed'
				: asset.status === 'needs_attention'
					? 'failed'
					: 'pending',
		decisionKind: candidates.length
			? style
				? 'choose_style'
				: 'choose_outfit'
			: style
				? 'accept_style'
				: 'accept_outfit',
		candidates: candidates.map((c) => c.candidateId),
		ready,
	}
}

export function visualAssets(project: DomainProject, workId: string) {
	const assets = project.store.listAssets(workId)
	const style = primaryStyle(project, workId, assets)
	return { style, ...initialOutfits(project, workId, assets) }
}

export function reviewGate(
	ctx: ReviewContext,
	workId: string,
	plan: EffectiveWorkflowPlan,
	stepId: string,
	gateKey: string,
	chapter?: ChapterRecord,
): WorkRunOutcome | undefined {
	const { project } = ctx
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到当前作品。')
	const chapterNow = chapter
		? project.store.getChapter(workId, chapter.chapterId)
		: undefined
	const policy = manualChecks(plan)
	const special = ['outline', 'first_chapter_visual', 'ch1_playtest'].includes(
		stepId,
	)
	if (
		!special &&
		!shouldPauseAfterStep(plan, stepId) &&
		stepId !== 'chapter_publish'
	)
		return
	const playtest = stepId === 'ch1_playtest'
	const publicationId =
		playtest && chapterNow?.published
			? currentPublicationId(project, workId, chapterNow.chapterId)
			: undefined
	if (
		playtest &&
		(!publicationId ||
			!plan.stepMap.ch1_playtest.enabled ||
			chapterNow?.chapterId !==
				adaptationChapters(project, workId)[0]?.chapterId)
	)
		return
	const scope: ObjectRef = chapterNow
		? {
				kind: 'chapter',
				id: chapterNow.chapterId,
				chapterId: chapterNow.chapterId,
				revision: chapterNow.revision,
			}
		: { kind: 'work', id: workId, revision: work.revision }
	const planRevision = revisionOf(plan.stepMap[stepId] ?? { stepId })
	const events: SchedulerEvent[] = []
	const state = project.store.runInTransaction(() => {
		const previous = currentGate(project, workId, stepId, scope.id)
		if (
			previous &&
			stepId === 'ch1_playtest' &&
			!gateMatches(project, previous)
		)
			supersedeGate(project, previous)
		const gate = ensureGate(project, workId, stepId, planRevision, scope)
		const producer = findOrCreateProducerSession(project, workId)
		const issuer: GateIssuer = {
			sessionId: producer.sessionId,
			issue(result, proposalId) {
				const title = sanitizeCardText(`请确认：${result.label}`)
				const step = plan.stepMap[stepId]
				const note = step?.pauseAfter && step.options?.pauseNote
				const summary = sanitizeCardText(
					note ? `${result.summary}\n${note}` : result.summary,
				)
				const fields = chapterNow
					? [
							{
								label: '对应章节',
								value: sanitizeCardText(
									`第 ${chapterNow.seq} 章「${chapterNow.title}」`,
								),
							},
						]
					: []
				assertHonestProvenance('pipeline', `${title}\n${summary}`)
				const card: UiCard = {
					cardId: proposalId,
					kind: 'proposal',
					status: 'pending_confirm',
					title,
					summary,
					fields,
					badges: [PROVENANCE_BADGES.pipeline, '等待确认'],
					actions: [
						{
							id: 'approve_gate',
							label: '确认并继续',
							kind: 'primary',
							actionType: 'approve_proposal',
							payload: { workId, stepId, gateKey, proposalId },
						},
					],
				}
				const entry = persistUiCard(project, producer.sessionId, card, {
					actor: 'system',
					focus: chapterNow
						? { kind: 'chapter', id: chapterNow.chapterId }
						: null,
				})
				events.push({
					type: 'gate_paused',
					workId,
					stepId,
					gateKey,
					chapterId: chapterNow?.chapterId,
					card,
				})
				return {
					entryId: entry.entryId,
					summary: {
						title,
						summary,
						fields,
						stepId,
						stepLabel: result.label,
						gateKey,
						chapterId: chapterNow?.chapterId,
					},
				}
			},
		}
		const label = buildGateLabel(stepId, chapterNow)
		const summary = buildGateSummary({
			stepId,
			workTitle: work.title,
			volumeLabel: volumeDisplayLabel(work.volumeId),
			stepLabel: label,
			chapter: chapterNow,
		})
		const offer = (part: ReviewResult) =>
			offerResult(project, gate, part, issuer)
		if (stepId === 'outline') {
			const target = {
				kind: 'outline',
				id: workId,
				revision: outlineRevision(project, workId),
			}
			const outline = offer({
				kind: 'outline',
				target,
				manual: policy.outline,
				inspection: 'skipped',
				decisionKind: 'outline',
				ready: true,
				label,
				summary,
			})
			const images = illustrationSources(project, workId)
			if (outline.status === 'accepted' && images.length) {
				const part = offer({
					kind: 'illustrations',
					target: {
						kind: 'illustrations',
						id: workId,
						revision: revisionOf(images.map((i) => i.illustrationId)),
					},
					manual: policy.illustrations,
					inspection: 'skipped',
					decisionKind: 'screen_illustrations',
					ready: true,
					label: '原书插图筛选',
					summary: '资料员已列出原书插图，请核对取舍和用途。',
				})
				if (
					part.status === 'accepted' &&
					!policy.illustrations &&
					images.some((i) => !i.screenedBy)
				)
					screenIllustrations(project, workId, images, 'archivist')
			}
			return syncGate(project, gate)
		}
		if (stepId === 'first_chapter_visual') {
			const { style, outfits, missing } = visualAssets(project, workId)
			if (!style) return syncGate(project, gate, true)
			const first = offer(resultForVisual(project, style, plan))
			if (first.status === 'accepted') {
				for (const look of missing) {
					const assetId = `${look.characterId}/${look.outfitId}/neutral`
					outfits.push(
						project.store.upsertAsset({
							workId,
							assetId,
							kind: 'character',
							scopeLevel: 'work',
							scopeId: workId,
							filePath: defaultAssetFilePath(work.volumeId, workId, assetId),
							status: 'pending',
							metadata: { ...look, initialVisual: true },
						}),
					)
				}
				for (const asset of outfits)
					offer(
						resultForVisual(
							project,
							asset,
							plan,
							style.currentContent ?? undefined,
						),
					)
			}
			return syncGate(project, gate)
		}
		offer({
			kind: playtest ? 'playtest' : 'checkpoint',
			target: scope,
			manual: playtest ? policy.firstChapter : true,
			inspection: 'skipped',
			decisionKind: playtest ? 'playtest' : 'checkpoint',
			ready: true,
			label,
			summary,
			...(publicationId ? { publicationId } : {}),
		})
		return syncGate(project, gate)
	})
	if (state.ready) {
		project.store.updateWorkStatus(workId, 'waiting_confirm')
		for (const e of events) ctx.emit(e)
		return {
			status: 'waiting_confirm',
			detail:
				'等待你确认' +
				(state.ready.kind === 'illustrations'
					? '原书插图'
					: buildGateLabel(stepId, chapterNow)) +
				'。',
		}
	}
	if (!state.done)
		return {
			status: 'needs_attention',
			detail: '还没有符合当前要求的可审成果，请在对应任务中继续制作。',
		}
	return
}

export function gateMatches(project: DomainProject, gate: Gate) {
	const work = project.store.getWork(gate.workId)
	if (!work) return false
	const scope = JSON.parse(gate.inputRef) as ObjectRef
	const chapter =
		gate.scopeKind === 'chapter'
			? project.store.getChapter(gate.workId, gate.scopeId)
			: undefined
	const plan = evaluateWorkflowPlan(project, {
		workId: work.workId,
		volumeId: chapter?.volumeId ?? work.volumeId,
		chapterId: chapter?.chapterId,
	})
	if (
		revisionOf(plan.stepMap[gate.stepId] ?? { stepId: gate.stepId }) !==
		gate.planRevision
	)
		return false
	if (gate.stepId === 'ch1_playtest') {
		const id = currentPublicationId(project, gate.workId, gate.scopeId)
		return Boolean(
			id &&
				chapter?.revision === scope.revision &&
				gateParts(project, gate).some((p) => p.publicationId === id),
		)
	}
	if (gate.scopeKind === 'chapter') return chapter?.revision === scope.revision
	if (work.revision !== scope.revision) return false
	const parts = gateParts(project, gate)
	if (gate.status === 'completed' && gate.stepId === 'first_chapter_visual') {
		const { style, outfits, missing } = visualAssets(project, gate.workId)
		if (
			!style ||
			missing.length > 0 ||
			!parts.some((p) => p.kind === 'style' && p.target.id === style.assetId) ||
			outfits.some(
				(a) =>
					!parts.some((p) => p.kind === 'outfit' && p.target.id === a.assetId),
			)
		)
			return false
	}
	return parts.every((p) => {
		if (p.kind === 'outline')
			return p.resultRef?.revision === outlineRevision(project, work.workId)
		if (p.kind === 'illustrations')
			return (
				p.target.revision ===
				revisionOf(
					illustrationSources(project, work.workId).map(
						(i) => i.illustrationId,
					),
				)
			)
		if (p.target.kind !== 'asset') return true
		const asset = project.store.getAsset(work.workId, p.target.id)
		if (!asset) return false
		if (p.status === 'accepted')
			return (
				asset.revision === p.resultRef?.revision &&
				Boolean(p.adoptedRef) &&
				asset.currentContent?.contentId === p.adoptedRef?.contentId &&
				asset.status === 'drawn'
			)
		return p.target.revision === asset.revision
	})
}

export function currentCompletion(
	project: DomainProject,
	workId: string,
	stepId: string,
	scopeId = workId,
) {
	const gate = currentGate(project, workId, stepId, scopeId)
	return gate?.status === 'completed' && gateMatches(project, gate)
}

// 旧手动开关不能继续阻塞新计划，也不能把旧批准当作新计划的许可。
// 保留已交付的正式成果；在制作槽里以新计划重新求值（含自动采用和监修）。
export function retireChangedReviews(project: DomainProject, workId: string) {
	return project.store.runInTransaction(() => {
		let changed = false
		for (const gate of latestGates(project, workId)) {
			if (gate.status !== 'waiting' || gateMatches(project, gate)) continue
			supersedeGate(project, gate)
			changed = true
		}
		return changed
	})
}
