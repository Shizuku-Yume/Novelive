import type { VolumeSkeleton } from '@novelive/format/model'
import {
	persistUiCard,
	sanitizeCardText,
	type UiCard,
} from '../../../agent-runtime'
import type { ContentRef, DecisionRef, ObjectRef } from '../../../contract/refs'
import {
	chapterHeading,
	isFlagged,
	listAssetCandidates,
	primaryStyle,
	volumeDisplayLabel,
	workAssetLabel,
} from '../../../domain/assets'
import { reviewContent } from '../../../domain/decisions'
import {
	currentGate,
	dropOutfitParts,
	ensureGate,
	type Gate,
	type GateIssuer,
	gateParts,
	initialOutfits,
	latestGates,
	offerResult,
	outfitOwner,
	outfitPrimaryIds,
	type ReviewResult,
	retireStartedProposals,
	supersedeGate,
	syncGate,
	tracksParts,
} from '../../../domain/gates'
import { illustrationSources } from '../../../domain/illustrations'
import { adaptationChapters, outlineRevision } from '../../../domain/outline'
import {
	type AssetRecord,
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
} from '../../../domain/project'
import { currentPublicationId } from '../../../domain/publication'
import { savePictureForecast } from '../../../domain/usage'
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
	skeleton?: VolumeSkeleton
	project: DomainProject
	emit: (event: SchedulerEvent) => void
	sourceEdit?: { rebase?: number; resubmits?: string }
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
	// 创作者点名重画的不必先过监修，直接给他看。
	const asked = new Set(
		project.database
			.prepare('SELECT group_id FROM rework_target WHERE work_id=?')
			.all(asset.workId)
			.map((r) => r.group_id),
	)
	const currentCandidates = listAssetCandidates(
		project,
		asset.workId,
		asset.assetId,
	).filter(
		(c) =>
			c.state === 'pending' &&
			c.targetRevision === asset.revision &&
			(style || c.styleRef?.contentId === styleRef?.contentId),
	)
	const reviewed = new Set(
		currentCandidates
			.filter((c) => c.inspectionSummary)
			.map((c) => c.candidateId),
	)
	const siblings =
		inspect && currentCandidates.length > 1
			? outfitPrimaryIds(project, asset.workId, asset.assetId)
			: undefined
	const candidates = currentCandidates.filter((c) => {
		if (!inspect || c.inspectionSummary || asked.has(c.groupId)) return true
		const primary = siblings?.get(c.candidateId)
		return primary && reviewed.has(primary)
	})
	const flagged =
		reviewed.size > 0 &&
		candidates.every((c) => !c.inspectionSummary || isFlagged(c))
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
		label: style
			? '主视觉与画风'
			: workAssetLabel(project, asset.workId, `${characterId}/${outfitId}`),
		summary: flagged
			? '监修意见已附在对应的候选图旁。可以直接选用一张，也可以退回重画。'
			: style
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
			: flagged
				? 'failed'
				: ready
					? candidates.length && !candidates.some((c) => c.inspectionSummary)
						? 'skipped'
						: 'passed'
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

// 直聊只接续动手前正在等人的目录门禁；不能替已处理的提案重新开工。
export function beforeSourceEdit(ctx: ReviewContext, workId: string) {
	const { project } = ctx
	const gate = currentGate(project, workId, 'outline')
	if (gate?.status !== 'waiting') return
	const part = gateParts(project, gate).find((p) => p.status === 'ready')
	if (!part?.proposalId) return
	const { proposalId } = part
	const revision = outlineRevision(project, workId)
	const outline = reviewContent(project, workId, 'outline')
	const images =
		part.kind === 'illustrations'
			? reviewContent(project, workId, part.kind)
			: undefined
	return () => {
		if (project.store.getProposal(proposalId)?.status !== 'pending') return
		const plan = evaluateWorkflowPlan(project, {
			workId,
			volumeId: project.store.getWork(workId)?.volumeId,
		})
		if (revisionOf(plan.stepMap.outline) !== gate.planRevision) return
		const current = outlineRevision(project, workId)
		const changed =
			revision !== current &&
			reviewContent(project, workId, 'outline') !== outline
		// 插图待审时若目录本身也变了，走正常换门禁流程，先审新目录。
		const sourceEdit =
			images && changed
				? undefined
				: {
						rebase: !changed && current !== revision ? current : undefined,
						resubmits:
							images &&
							reviewContent(project, workId, 'illustrations') !== images
								? proposalId
								: undefined,
					}
		reviewGate({ ...ctx, sourceEdit }, workId, plan, 'outline', 'outline')
	}
}

export function reviewGate(
	ctx: ReviewContext,
	workId: string,
	plan: EffectiveWorkflowPlan,
	stepId: string,
	gateKey: string,
	chapter?: ChapterRecord,
	resubmission?: DecisionRef,
): WorkRunOutcome | undefined {
	const { project } = ctx
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到当前作品。')
	const chapterNow = chapter
		? project.store.getChapter(workId, chapter.chapterId)
		: undefined
	const policy = manualChecks(plan)
	const special = onceSteps.has(stepId)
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
	if (
		special &&
		currentCompletion(project, workId, stepId, chapterNow?.chapterId)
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
		// 资料员调整目录或筛图也会更新作品版本。只将自己的返工绑定到新输入，
		// 不重开已经确认且内容未变的目录，也不让旧返工覆盖后来的决定。
		if (resubmission) {
			if (
				!previous ||
				previous.gateId !== resubmission.gateId ||
				!gateParts(project, previous).some(
					(p) =>
						p.status === 'returned' &&
						p.proposalId === resubmission.proposalId &&
						p.resultRevision === resubmission.resultRevision,
				)
			)
				throw new DomainProjectError(
					'conflict',
					'这份成果已更新，请核对当前审阅。',
				)
		}
		if (previous && (resubmission || ctx.sourceEdit)) {
			project.database
				.prepare('UPDATE workflow_gate SET input_ref=? WHERE gate_id=?')
				.run(JSON.stringify(scope), previous.gateId)
			// 原样重存也会递增目录版本。只对齐基版，不重发卡或改写历史决定。
			if (ctx.sourceEdit?.rebase !== undefined) {
				const ref = JSON.stringify({
					kind: 'outline',
					id: workId,
					revision: ctx.sourceEdit.rebase,
				})
				project.database
					.prepare(
						"UPDATE gate_part SET result_ref=?,target_ref=? WHERE gate_id=? AND kind='outline'",
					)
					.run(ref, ref, previous.gateId)
				project.database
					.prepare(
						"UPDATE proposal SET result_ref=? WHERE gate_id=? AND decision_kind='outline' AND status='pending'",
					)
					.run(ref, previous.gateId)
			}
		}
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
								value: sanitizeCardText(chapterHeading(chapterNow)),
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
			if (outline.status === 'accepted' && !policy.outline)
				savePictureForecast(project, workId, 'outline', ctx.skeleton)
			const images = illustrationSources(project, workId)
			if (outline.status === 'accepted' && images.length) {
				offer({
					kind: 'illustrations',
					target: {
						kind: 'illustrations',
						id: workId,
						revision: revisionOf(images.map((i) => i.illustrationId)),
					},
					manual: policy.illustrations,
					inspection: 'skipped',
					decisionKind: 'screen_illustrations',
					resubmits: resubmission?.proposalId ?? ctx.sourceEdit?.resubmits,
					ready: true,
					label: '原书插图筛选',
					summary: '资料员已列出原书插图，请核对取舍和用途。',
				})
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
				dropOutfitParts(
					project,
					gate,
					new Set(outfits.map((asset) => asset.assetId)),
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
	retireStartedProposals(project, workId)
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
	if (!state.done) {
		const gate = currentGate(project, workId, stepId, scope.id)
		const waiting = (gate ? gateParts(project, gate) : []).flatMap((p) =>
			p.status !== 'accepted' && p.target.assetId
				? [`「${workAssetLabel(project, workId, p.target.assetId)}」`]
				: [],
		)
		return {
			status: 'needs_attention',
			detail: waiting.length
				? `${waiting.join('、')}还没有画好`
				: `${buildGateLabel(stepId, chapterNow)}还没有做完`,
		}
	}
	return
}

// 通过后不再重审：之后的改动都是创作者自己的决定，新造型按普通素材出图。
const onceSteps = new Set(['outline', 'first_chapter_visual', 'ch1_playtest'])

export function gateMatches(project: DomainProject, gate: Gate) {
	const work = project.store.getWork(gate.workId)
	if (!work) return false
	if (gate.status === 'completed' && onceSteps.has(gate.stepId)) {
		if (gate.stepId !== 'first_chapter_visual') return true
		// 画风先过、造型后补进同一道门禁：造型也定过才算完。
		if (gateParts(project, gate).some((p) => p.kind === 'outfit')) return true
		const { outfits, missing } = visualAssets(project, gate.workId)
		return outfits.length === 0 && missing.length === 0
	}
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
	if (!tracksParts(gate) && work.revision !== scope.revision) return false
	const parts = gateParts(project, gate)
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
	// 试玩是给整部作品定调：前面补进序章或改了章序，也沿用那次通过。
	if (stepId === 'ch1_playtest')
		return latestGates(project, workId).some(
			(g) => g.stepId === stepId && g.status === 'completed',
		)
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
