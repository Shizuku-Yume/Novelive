import { createHash } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import type { ObjectRef } from '../../contract/refs'
import {
	adoptFormalAssetCandidate,
	decideAssetCandidateTarget,
	failureTarget,
	getAssetCandidate,
	getAttempt,
	retryDemand,
} from '../assets'
import { discardDraft } from '../drafts'
import {
	type ProductionDemand,
	productionDemand,
	stopIntent,
} from '../execution'
import { commitGatePart, currentGate, readGate, supersedeGate } from '../gates'
import { illustrationSources, screenIllustrations } from '../illustrations'
import { finishItem } from '../items'
import { outlineEntries, prepareOutline } from '../outline'
import {
	commitDomainWrite,
	contentRevision,
	type DomainProject,
	type ProposalRecord,
	validateDomainDocument,
} from '../project'
import { approveBatch } from '../rework'
import { discardAcceptedMarks, discardMark, type ProposedMark } from '../script'
import { savePictureForecast } from '../usage'
import type { Decision, QueueEffect, RuleChange } from './types'
import { conflict, payloadFor, proposalFor } from './validate'

type Prepared = Awaited<ReturnType<typeof prepareOutline>>
function adjustOutline(project: DomainProject, writes: ObjectRef[]) {
	for (const target of writes) {
		const gate = currentGate(project, target.id, 'outline')
		if (!gate) continue
		const ref = JSON.stringify(target)
		project.database
			.prepare(
				"UPDATE gate_part SET result_ref=?,target_ref=? WHERE gate_id=? AND kind='outline' AND status='accepted'",
			)
			.run(ref, ref, gate.gateId)
	}
}

function queueChapterRepair(
	project: DomainProject,
	workId: string,
	chapterId: string,
	writes: ObjectRef[],
): ProductionDemand {
	const chapter = project.store.updateChapterStatus(
		workId,
		chapterId,
		'pending',
		{
			published: false,
			bumpRevision: true,
		},
	)
	writes.push({
		kind: 'chapter',
		id: chapterId,
		chapterId,
		revision: chapter.revision,
	})
	return {
		...productionDemand(workId),
		kind: 'repair',
		targetId: chapterId,
		inputRef: {
			chapterId,
			inputChapterRevision: chapter.revision,
			upstreamResultRefs: [],
		},
	}
}

function recordOrdinary(
	project: DomainProject,
	row: Decision,
	p: ProposalRecord,
	writes: ObjectRef[],
	effect: QueueEffect,
) {
	const { workId, targetId, actionKind } = p
	if (actionKind === 'rules.write') {
		const { after, before } = payloadFor(p) as RuleChange
		if (!after) project.store.deleteRoleRule(targetId)
		else if (before) project.store.updateRoleRule(targetId, after)
		else
			project.store.addRoleRule({
				...after,
				ruleId: targetId,
				workId,
				scopeChapterId: after.scopeChapterId ?? undefined,
				sourceSessionId: p.sessionId,
			})
		writes.push({
			kind: 'rule',
			id: targetId,
			revision: contentRevision(after),
		})
		return
	}
	const demands = approveBatch(project, p)
	if (demands) {
		effect.demand = demands[0]
		effect.additional = demands.slice(1)
		return
	}
	const payload = payloadFor(p)
	const demand = productionDemand(workId)
	if (
		actionKind === 'redo_chapter' ||
		actionKind === 'downstream_chapter_rework'
	) {
		effect.demand = queueChapterRepair(project, workId, targetId, writes)
	} else if (actionKind === 'resynthesize_volume') {
		writes.push({
			kind: 'work',
			id: workId,
			revision: project.store.bumpWorkRevision(workId),
		})
		effect.demand = demand
	} else if (
		actionKind === 'batch_redraw' ||
		actionKind === 'art.desensitize'
	) {
		const asset =
			actionKind === 'art.desensitize' &&
			typeof payload.failedAttemptId === 'string'
				? failureTarget(
						project,
						getAttempt(project, workId, payload.failedAttemptId),
					)
				: (project.store.getAsset(workId, targetId) ?? conflict())
		if (asset.assetId !== targetId) conflict()
		const revised =
			actionKind === 'batch_redraw'
				? project.store.updateAssetStatus(workId, targetId, 'stale', {
						bumpRevision: true,
					})
				: project.store.upsertAsset({
						...asset,
						status: 'pending',
						revision: asset.revision + 1,
						metadata: {
							...asset.metadata,
							description: payload.proposedVisual,
							promptSummary: payload.proposedVisual,
							desensitizedGuidance: payload.proposedVisual,
							desensitizedReason: payload.reason,
							desensitizedAt: Date.now(),
						},
					})
		writes.push({
			kind: 'asset',
			id: targetId,
			assetId: targetId,
			revision: revised.revision,
		})
		if (actionKind === 'art.desensitize') {
			const selected =
				project.database
					.prepare(
						'SELECT failed_attempt_id,current_attempt_id FROM asset_resolution WHERE work_id=? AND claim_id=?',
					)
					.get(workId, row.input.decisionId) ?? conflict()
			effect.demand = retryDemand(
				project,
				getAttempt(project, workId, String(selected.failed_attempt_id)),
				String(selected.current_attempt_id),
				'change_visual',
				[payload.proposedVisual, row.input.reason].filter(Boolean).join('\n'),
			)
			return
		}
		effect.demand = {
			...demand,
			kind: 'batch',
			targetId,
			inputRef: {
				assetId: targetId,
				assetRevision: revised.revision,
				upstreamResultRefs: [],
			},
		}
	} else if (
		row.ref.decisionKind === 'generic_confirm' &&
		p.targetKind === 'chapter'
	) {
		const c = project.store.updateChapterStatus(workId, targetId, 'pending', {
			bumpRevision: true,
		})
		writes.push({
			kind: 'chapter',
			id: targetId,
			chapterId: targetId,
			revision: c.revision,
		})
	} else if (actionKind === 'propose_marks') {
		const marks = Array.isArray(payload.marks)
			? (payload.marks as ProposedMark[])
			: []
		const chapterId =
			typeof payload.chapterId === 'string' ? payload.chapterId : workId
		for (const mark of marks) discardAcceptedMarks(project, workId, mark.name)
		const names = marks.map((m) => m.name).join('、')
		project.store.sessions.recordChange({
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: chapterId,
			title: '接受标注',
			summary: names,
			change: {
				kind: 'text',
				before: '待确认',
				after: `已接受：${names}`,
			},
		})
		writes.push({
			kind: 'work',
			id: workId,
			revision: project.store.bumpWorkRevision(workId),
		})
	}
}

function abandonedGroups(project: DomainProject, row: Decision) {
	if (row.input.decision !== 'return') return []
	const groups = new Set<string>()
	for (const id of row.ref.orderedCandidateIds ?? []) {
		const candidate = getAssetCandidate(project, id)
		if (
			!candidate ||
			candidate.workId !== row.ref.workId ||
			candidate.assetId !== row.ref.target.id ||
			candidate.state !== 'pending'
		)
			conflict()
		groups.add(candidate.groupId)
	}
	return [...groups]
}
// 只比较创作者实际核对的内容。重写设定、更新时间或原样重存，均不算修订。
export function reviewContent(
	project: DomainProject,
	workId: string,
	kind: string,
) {
	const rows =
		kind === 'outline'
			? outlineEntries(project, workId).map((c) => [
					c.volumeId,
					c.chapterId,
					c.title,
					c.participatesInAdaptation,
					c.paragraphs.map((p) => p.anchorId),
				])
			: illustrationSources(project, workId).map((i) => [
					i.illustrationId,
					i.keep,
					i.category,
					i.use,
					i.note,
				])
	return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

function recordGate(
	project: DomainProject,
	row: Decision,
	writes: ObjectRef[],
	effect: QueueEffect,
	groups: string[],
) {
	const { ref, input } = row
	const { workId, target } = ref
	const { selection, decision } = input
	if (!ref.gateId) return
	const gate = readGate(project, workId, ref.gateId)
	const approved = decision === 'approve'
	const asset =
		target.kind === 'asset'
			? project.store.getAsset(workId, target.id)
			: undefined
	if (approved && selection && 'illustrations' in selection) {
		screenIllustrations(project, workId, selection.illustrations, 'user')
		discardDraft(project, {
			workId,
			kind: 'review',
			ownerId: 'illustrations',
			baseRevision: ref.resultRevision,
			partId: ref.partId,
		})
		if (ref.partId)
			discardDraft(project, {
				workId,
				kind: 'review',
				ownerId: 'illustrations',
				baseRevision: ref.resultRevision,
			})
		writes.push(target)
	}
	if (approved && asset?.currentContent)
		writes.push({
			...target,
			revision: asset.revision,
			contentRef: asset.currentContent,
		})
	const unblocked = commitGatePart(
		project,
		ref,
		approved,
		approved ? (asset?.currentContent ?? undefined) : undefined,
	)
	if (decision === 'reject' && ref.decisionKind === 'outline') {
		// 这里只结束未完成的核对和对应制作请求；书库工程的移除属于独立操作。
		supersedeGate(project, gate)
		finishItem(project, workId, ref.itemId, 'resolved', {
			workId,
			view: 'stage',
			itemId: ref.itemId,
		})
		stopIntent(project, workId, '已放弃本次导入核对')
		project.database
			.prepare(
				"UPDATE task_execution SET status='superseded',finished_at=? WHERE work_id=? AND task_kind='production' AND status IN ('held','queued') AND started_at IS NULL",
			)
			.run(Date.now(), workId)
		project.database
			.prepare(
				'UPDATE work SET outline_draft=NULL,production_requested=0 WHERE work_id=?',
			)
			.run(workId)
	} else if (
		decision === 'return' &&
		target.kind === 'chapter' &&
		(ref.decisionKind === 'checkpoint' || ref.decisionKind === 'playtest')
	) {
		effect.demand = queueChapterRepair(project, workId, target.id, writes)
	} else if (!approved) {
		for (const groupId of groups)
			decideAssetCandidateTarget(
				project,
				workId,
				groupId,
				target.id,
				'abandoned',
			)
		const demand: ProductionDemand = {
			...productionDemand(workId),
			kind: 'return',
			targetId: target.id,
		}
		if (!asset) {
			effect.returnedContent = reviewContent(project, workId, target.kind)
		} else {
			const changed = project.store.updateAssetStatus(
				workId,
				asset.assetId,
				'pending',
				{ bumpRevision: true },
			)
			demand.kind = 'visual'
			demand.inputRef = {
				assetId: asset.assetId,
				assetRevision: changed.revision,
				upstreamResultRefs: [],
			}
		}
		effect.demand = demand
	} else if (unblocked) {
		effect.front = true
		effect.demand = productionDemand(workId)
	}
	writes.push({
		kind: 'gate_part',
		id: ref.partId ?? gate.gateId,
		revision: ref.resultRevision,
	})
}

export async function writeDecision(
	project: DomainProject,
	row: Decision,
	options: {
		validate: () => void
		record: (p: ProposalRecord, effect: QueueEffect) => void
		prepared?: Prepared
	},
) {
	const { input, ref } = row
	const { workId, selection, decision, decisionId, proposalId } = input
	const p = proposalFor(project, workId, proposalId)
	const groups = abandonedGroups(project, row)
	const outline =
		selection && 'baseRevisions' in selection
			? (options.prepared ?? (await prepareOutline(project, workId, selection)))
			: undefined
	// 回看修订没有门禁，不能把修订时的用量当作首次确认时的读数。
	const confirmOutline =
		ref.gateId && decision === 'approve' && ref.decisionKind === 'outline'
	const skeleton = confirmOutline
		? await project.readOptional(
				projectFiles.skeleton(
					(project.store.getWork(workId) ?? conflict()).volumeId,
				),
			)
		: undefined
	const plan = outline?.plans.get(workId)
	if (skeleton && plan) {
		// 只沿用整批调整后仍保有相同原段的章。改名、重排和前章拆分不改变本章的动作数。
		const unchanged = new Set(plan.before.map((c) => c.chapterId))
		for (const { old, structural } of plan.effects)
			if (structural) unchanged.delete(old.chapterId)
		skeleton.chapters = skeleton.chapters.filter((c) =>
			unchanged.has(c.chapterId),
		)
	}
	const adopt = selection && 'candidateId' in selection ? selection : undefined
	const markFiles = new Map<string, string | null>()
	if (decision === 'approve' && p.actionKind === 'propose_marks') {
		const payload = payloadFor(p)
		const marks = Array.isArray(payload.marks)
			? (payload.marks as ProposedMark[])
			: []
		if (!marks.length) conflict('标记提案内容为空。')
		const workRecord = project.store.getWork(workId) ?? conflict()
		const file = projectFiles.work(workRecord.volumeId, workId)
		const workDoc = await project.read(file)
		for (const mark of marks) {
			if (Object.hasOwn(workDoc.settings.customMarks, mark.name))
				conflict(`标记「${mark.name}」已存在，请刷新后再决定。`)
		}
		const nextCustomMarks = { ...workDoc.settings.customMarks }
		for (const mark of marks)
			nextCustomMarks[mark.name] = { css: mark.css, perChar: mark.perChar }
		markFiles.set(
			file.path,
			`${JSON.stringify(
				validateDomainDocument(file, {
					...workDoc,
					settings: { ...workDoc.settings, customMarks: nextCustomMarks },
				}),
				null,
				'\t',
			)}\n`,
		)
	}
	options.validate()
	const record = () => {
		if (!adopt) options.validate()
		const effect: QueueEffect = { front: false }
		const writes = outline?.record() ?? []
		if (ref.gateId) recordGate(project, row, writes, effect, groups)
		else if (decision === 'approve' && !outline)
			recordOrdinary(project, row, p, writes, effect)
		if (outline) adjustOutline(project, writes)
		if (confirmOutline)
			savePictureForecast(project, workId, 'outline', skeleton)
		if (decision !== 'approve') {
			if (p.actionKind === 'propose_marks') {
				const payload = payloadFor(p)
				const ids = Array.isArray(payload.suggestionIds)
					? (payload.suggestionIds as string[])
					: []
				for (const id of ids) discardMark(project, workId, id)
			}
			project.database
				.prepare(
					"UPDATE proposal SET status='rejected' WHERE proposal_id=? AND status='approved'",
				)
				.run(proposalId)
		}
		if (!ref.gateId && !effect.demand && ref.decisionKind !== 'change_visual')
			finishItem(project, workId, ref.itemId, 'resolved', {
				workId,
				view: outline ? 'stage' : 'session',
				proposalId,
				sessionId: p.sessionId,
			})
		options.record(p, effect)
		const result = project.database
			.prepare(
				"UPDATE decision SET writes=?,queue_effect=?,state='written' WHERE decision_id=? AND state='claimed'",
			)
			.run(JSON.stringify(writes), JSON.stringify(effect), decisionId)
		if (!result.changes) conflict('本次决定已写入。')
	}
	if (adopt) {
		const work = project.store.getWork(workId) ?? conflict()
		const asset = project.store.getAsset(workId, adopt.assetId) ?? conflict()
		return adoptFormalAssetCandidate(project, {
			workId,
			volumeId: work.volumeId,
			assetId: adopt.assetId,
			candidateId: adopt.candidateId,
			targetRevision: asset.revision,
			metadata: asset.metadata,
			sessionId: p.sessionId,
			onRecord: record,
		})
	}
	const files = new Map<string, string | null>([
		...(outline?.files ?? []),
		...markFiles,
	])
	await commitDomainWrite(project, { files, record })
}
