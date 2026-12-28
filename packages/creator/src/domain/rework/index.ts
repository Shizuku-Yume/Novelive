import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandInput } from '../../contract'
import type { InputRef } from '../../contract/refs'
import {
	actions,
	type Batch,
	type ReworkPreview,
	type ReworkTarget,
} from '../../contract/rework'
import {
	chapterDisplayLabel,
	getAssetCandidate,
	listAssetReferences,
	primaryStyle,
	volumeDisplayLabel,
	workAssetLabel,
} from '../assets'
import {
	type ProductionDemand,
	productionDemand,
	requestTask,
	unverifiedImageRequests,
} from '../execution'
import {
	type DomainProject,
	DomainProjectError,
	type ProposalRecord,
} from '../project'

export const digest = (o: unknown) =>
	createHash('sha256').update(JSON.stringify(o)).digest('hex')
export function invalid(message: string): never {
	throw new DomainProjectError('conflict', message)
}
const strings = (values: unknown[]) => [
	...new Set(values.filter((v): v is string => typeof v === 'string' && !!v)),
]
export function scope(p: DomainProject, i: CommandInput<'crew.rework.scope'>) {
	const { workId } = i
	const style = primaryStyle(p, workId)?.currentContent
	const refs = p.database
		.prepare(
			'SELECT asset_id,chapter_id,scene_id,usage,seq FROM chapter_asset_ref JOIN chapter USING(work_id,chapter_id) WHERE work_id=? ORDER BY seq,scene_id,asset_id,usage',
		)
		.all(workId)
	const errors = p.database
		.prepare(
			"SELECT json_extract(target_ref,'$.id') id,item_id,failed_attempt_id,group_id FROM crew_item WHERE work_id=? AND source_kind='asset_failure' AND status='open'",
		)
		.all(workId)
	const all = p.store.listAssets(workId)
	const byId = new Map(all.map((a) => [a.assetId, a]))
	const selectedIds = (i.selectedIds ?? []).filter((id) => byId.has(id))
	const targets: ReworkTarget[] = []
	for (const a of all) {
		const { assetId, metadata: m, depicts } = a
		const characters = strings([m.characterId, ...(depicts?.characters ?? [])])
		const locations = strings([
			m.locationId,
			depicts?.location,
			...(['location', 'variant'].includes(a.kind)
				? [assetId.split('/')[0]]
				: []),
		])
		const failed = errors.find((x) => x.id === assetId)
		const reworkFailed =
			p.database
				.prepare(
					'SELECT status FROM rework_target WHERE work_id=? AND target_id=? AND kind=? ORDER BY rowid DESC LIMIT 1',
				)
				.get(workId, assetId, a.kind)?.status === 'failed'
		if (
			(i.failedOnly && !failed && !reworkFailed) ||
			(i.staleOnly && a.status !== 'stale') ||
			(i.assetIds && !i.assetIds.includes(assetId)) ||
			(i.characterIds &&
				!characters.some((x) => i.characterIds?.includes(x))) ||
			(i.locationIds && !locations.some((x) => i.locationIds?.includes(x)))
		)
			continue
		const uses: ReworkTarget['uses'] = [],
			sharedUses: ReworkTarget['uses'] = []
		for (const r of refs)
			if (r.asset_id === assetId) {
				const chapterId = String(r.chapter_id)
				const match =
					(!i.chapterIds || i.chapterIds.includes(chapterId)) &&
					(i.fromSeq === undefined || Number(r.seq) >= i.fromSeq) &&
					(i.toSeq === undefined || Number(r.seq) <= i.toSeq)
				;(match ? uses : sharedUses).push({
					chapterId,
					sceneId: String(r.scene_id),
					usage: String(r.usage),
				})
			}
		if (
			(i.chapterIds || i.fromSeq !== undefined || i.toSeq !== undefined) &&
			!uses.length
		)
			continue
		const base = a.baseAssetId ? byId.get(a.baseAssetId) : undefined
		const chapterId =
			uses[0]?.chapterId ??
			(typeof m.chapterId === 'string' ? m.chapterId : undefined)
		const inputRef: InputRef = {
			assetId,
			assetRevision: a.revision,
			baseAssetId: a.baseAssetId ?? undefined,
			baseRef: base?.currentContent ?? undefined,
			styleRef: a.kind !== 'style' ? (style ?? undefined) : undefined,
			chapterId,
			inputChapterRevision: chapterId
				? p.store.getChapter(workId, chapterId)?.revision
				: undefined,
			upstreamResultRefs: a.currentContent ? [a.currentContent] : [],
		}
		targets.push({
			targetId: assetId,
			kind: a.kind,
			inputRef,
			uses,
			sharedUses,
			characterIds: characters,
			locationIds: locations,
			stale: a.status === 'stale',
			failed: !!failed || reworkFailed,
			...(failed
				? {
						failedAttemptId: String(failed.failed_attempt_id),
						itemId: String(failed.item_id),
						groupId: failed.group_id ? String(failed.group_id) : undefined,
					}
				: {}),
		})
	}
	return { targets, selectedIds }
}
/** 这些章用到的图，连同表情照着画的那张立绘；不含主视觉。 */
function chapterImages(
	p: DomainProject,
	workId: string,
	chapterIds: readonly string[],
	{ characterIds, missingOnly }: CommandInput<'crew.rework.preview'>,
) {
	const assets = new Map(p.store.listAssets(workId).map((a) => [a.assetId, a]))
	const byChapter = new Map(chapterIds.map((id) => [id, new Set<string>()]))
	const add = (found: Set<string>, id: string) => {
		const asset = assets.get(id)
		if (!asset || asset.kind === 'style' || found.has(id)) return
		if (
			characterIds &&
			!(
				['character', 'expression'].includes(asset.kind) &&
				characterIds.includes(id.split('/')[0])
			)
		)
			return
		found.add(id)
		if (asset.baseAssetId) add(found, asset.baseAssetId)
	}
	for (const row of p.database
		.prepare(
			`SELECT DISTINCT chapter_id,asset_id FROM chapter_asset_ref JOIN chapter USING(work_id,chapter_id)
			WHERE work_id=? AND chapter_revision=revision AND chapter_id IN (SELECT value FROM json_each(?))`,
		)
		.all(workId, JSON.stringify(chapterIds))) {
		const found = byChapter.get(String(row.chapter_id))
		if (found) add(found, String(row.asset_id))
	}
	const all = new Set<string>()
	for (const found of byChapter.values()) {
		for (const id of found) {
			if (missingOnly && assets.get(id)?.status === 'drawn') found.delete(id)
			else all.add(id)
		}
	}
	return { byChapter, ids: [...all] }
}
export function preview(
	p: DomainProject,
	i: CommandInput<'crew.rework.preview'>,
): ReworkPreview {
	const {
		workId,
		actionKind,
		reason,
		candidateId,
		referenceIds = [],
		count = 1,
	} = i
	const work = p.store.getWork(workId) ?? invalid('找不到作品。')
	const ids = [...new Set(i.targets)]
	if (!reason.trim() || !ids.length) invalid('请选择返工对象并说明原因。')
	const frozenTargets: ReworkTarget[] = []
	const image = actionKind.includes('redraw')
	const repaint =
		actionKind === 'repaint' ? chapterImages(p, workId, ids, i) : undefined
	const repaintIds = repaint?.ids
	if (repaintIds && !repaintIds.length)
		invalid(
			i.missingOnly
				? '选中的章节里没有缺图，都已经画好了。'
				: '选中的章节里没有可以重画的图。',
		)
	if (image) {
		const byChapter = actionKind === 'redraw_chapter_assets'
		const byCharacter = actionKind === 'redraw_character_sprites'
		const rows = scope(p, {
			workId,
			chapterIds: byChapter ? ids : i.chapterIds,
			characterIds: byCharacter ? ids : undefined,
			assetIds: byChapter || byCharacter ? undefined : ids,
		}).targets
		const available = new Set<string>()
		for (const r of rows) {
			if (byCharacter && !['character', 'expression'].includes(r.kind)) continue
			for (const ref of listAssetReferences(p, workId, r.targetId))
				available.add(ref.referenceId)
			frozenTargets.push(r)
		}
		if (
			!frozenTargets.length ||
			ids.some(
				(id) =>
					!frozenTargets.some((r) =>
						byChapter
							? r.uses.some((u) => u.chapterId === id)
							: byCharacter
								? r.characterIds.includes(id)
								: r.targetId === id,
					),
			)
		)
			invalid('所选范围内找不到对应的图片。')
		if (candidateId) {
			const c = getAssetCandidate(p, candidateId)
			if (
				!c ||
				c.workId !== workId ||
				rows.length !== 1 ||
				c.assetId !== rows[0].targetId ||
				!existsSync(join(p.root, c.filePath))
			)
				invalid('所选候选已过期或不属于这张图。')
			rows[0].candidateId = candidateId
		}
		if (referenceIds.some((id) => !available.has(id)))
			invalid('参考附件不属于本次选择。')
	} else {
		if (candidateId || referenceIds.length || count !== 1)
			invalid('该任务不接受绘图选项。')
		for (const id of ids) {
			const volume = actionKind === 'resynthesize_volume'
			if (volume && work.volumeId !== id) invalid('只能综合当前卷。')
			const chapter = volume
				? undefined
				: (p.store.getChapter(workId, id) ?? invalid('找不到本章。'))
			if (repaint && !repaint.byChapter.get(id)?.size) continue
			const inputRef: InputRef = {
				chapterId: chapter?.chapterId,
				inputChapterRevision: chapter?.revision,
				upstreamResultRefs: [],
			}
			if (volume)
				inputRef.upstreamResultRefs = [
					{
						contentId: digest(
							p.store
								.listChapters(workId)
								.filter((c) => c.volumeId === id)
								.map((c) => [c.chapterId, c.revision, c.title]),
						),
						path: 'volume/' + id,
					},
				]
			frozenTargets.push({
				targetId: id,
				kind: volume ? 'volume' : 'chapter',
				inputRef,
				...(repaint
					? { repaintIds: [...(repaint.byChapter.get(id) ?? [])] }
					: {}),
				uses: [],
				sharedUses: [],
				characterIds: [],
				locationIds: [],
				stale: false,
				failed: false,
			})
		}
	}
	const impact = image
		? strings(
				frozenTargets.flatMap((r) =>
					[...r.uses, ...r.sharedUses].map((u) => u.chapterId),
				),
			)
		: actionKind === 'redo_chapter'
			? ['chapter_review', 'chapter_direct', 'chapter_paint']
			: actionKind === 'restage_chapter' || repaintIds
				? ['chapter_paint', 'chapter_inspect']
				: actionKind === 'resynthesize_volume'
					? ['chapter_write']
					: []
	const n = frozenTargets.length * count
	const result = {
		workId,
		actionKind,
		reason,
		referenceIds,
		count,
		frozenTargets,
		impact,
		usageRef: {
			images: repaintIds?.length ?? (image ? n : 0),
			turns: repaintIds?.length ?? n,
			preserveCurrent: true,
		},
		...(repaintIds ? { repaintIds } : {}),
	}
	return { ...result, previewRef: digest(result) }
}
export function createBatch(
	p: DomainProject,
	plan: ReworkPreview,
	proposalId?: string,
	batchId: string = randomUUID(),
) {
	const { workId, actionKind } = plan
	p.database
		.prepare('INSERT INTO rework_batch VALUES(?,?,?,?,?,?)')
		.run(
			batchId,
			workId,
			proposalId ?? null,
			actionKind,
			JSON.stringify(plan),
			Date.now(),
		)
	const add = p.database.prepare(
		"INSERT INTO rework_target(batch_id,target_id,work_id,kind,input_ref,status) VALUES(?,?,?,?,?,'proposed')",
	)
	for (const r of plan.frozenTargets)
		add.run(batchId, r.targetId, workId, r.kind, JSON.stringify(r.inputRef))
	return batchId
}
export function readBatch(p: DomainProject, workId: string, batchId: string) {
	const row = p.database
		.prepare(
			'SELECT preview,proposal_id FROM rework_batch WHERE work_id=? AND batch_id=?',
		)
		.get(workId, batchId)
	if (!row) invalid('本作品中没有该批返工。')
	const plan = JSON.parse(String(row.preview)) as ReworkPreview
	const targets: Batch['targets'] = p.database
		.prepare(
			'SELECT * FROM rework_target WHERE work_id=? AND batch_id=? ORDER BY rowid',
		)
		.all(workId, batchId)
		.map((r) => ({
			targetId: String(r.target_id),
			status: r.status as Batch['status'],
			taskId: r.task_id as string | null,
			executionId: r.execution_id as string | null,
			outputRef: r.output_ref as string | null,
			errorRef: r.error_ref as string | null,
			groupId: r.group_id as string | null,
			inputRef: JSON.parse(String(r.input_ref)),
			candidateIds: r.group_id
				? p.database
						.prepare(
							'SELECT candidate_id FROM asset_candidate WHERE group_id=? AND work_id=? AND asset_id=? ORDER BY rowid',
						)
						.all(r.group_id, workId, r.target_id)
						.map((c) => String(c.candidate_id))
				: [],
		}))
	const statuses = new Set(targets.map((t) => t.status))
	const status: Batch['status'] =
		statuses.size === 1
			? targets[0].status
			: statuses.has('running')
				? 'running'
				: statuses.has('queued')
					? 'queued'
					: statuses.has('stopped')
						? 'stopped'
						: 'partial_failure'
	const batch: Batch = {
		workId,
		batchId,
		targets,
		status,
		...(row.proposal_id ? { proposalId: String(row.proposal_id) } : {}),
	}
	return { plan, batch }
}
export function stillCurrent(
	p: DomainProject,
	plan: ReworkPreview,
	t: ReworkTarget,
	confirmingRequestKey?: string,
) {
	const { workId } = plan
	const {
		assetId,
		assetRevision,
		chapterId,
		inputChapterRevision,
		baseAssetId,
		baseRef,
		styleRef,
	} = t.inputRef
	if (
		chapterId &&
		p.store.getChapter(workId, chapterId)?.revision !== inputChapterRevision
	)
		return false
	if (t.kind === 'volume')
		return (
			preview(p, {
				workId,
				targets: [t.targetId],
				actionKind: plan.actionKind,
				reason: plan.reason,
			}).previewRef === plan.previewRef
		)
	if (!assetId) return true
	if (unverifiedImageRequests(p, workId, confirmingRequestKey).has(assetId))
		return false
	const refs = listAssetReferences(p, workId, assetId)
	if (
		plan.referenceIds.length &&
		plan.frozenTargets.length === 1 &&
		plan.referenceIds.some((id) => !refs.some((r) => r.referenceId === id))
	)
		return false
	const a = p.store.getAsset(workId, assetId)
	const candidate = t.candidateId
		? getAssetCandidate(p, t.candidateId)
		: undefined
	return (
		a?.revision === assetRevision &&
		(!baseAssetId ||
			p.store.getAsset(workId, baseAssetId)?.currentContent?.contentId ===
				baseRef?.contentId) &&
		(a?.kind === 'style' ||
			primaryStyle(p, workId)?.currentContent?.contentId ===
				styleRef?.contentId) &&
		(!t.candidateId ||
			(candidate !== undefined &&
				candidate.workId === workId &&
				candidate.assetId === assetId &&
				existsSync(join(p.root, candidate.filePath))))
	)
}
export function queueTargets(
	p: DomainProject,
	workId: string,
	batchId: string,
	retry?: string[],
) {
	const { plan, batch } = readBatch(p, workId, batchId)
	const pending = retry
		? batch.targets.filter((t) => retry.includes(t.targetId))
		: batch.targets
	if (
		!pending.length ||
		(retry && pending.length !== retry.length) ||
		pending.some((t) => t.status !== (retry ? 'failed' : 'proposed'))
	)
		invalid('只能重试本批中明确失败的目标。')
	const demands: ProductionDemand[] = []
	if (!retry)
		for (const id of plan.repaintIds ?? []) {
			const status = p.store.getAsset(workId, id)?.status
			if (status && status !== 'stale' && status !== 'pending')
				p.store.updateAssetStatus(workId, id, 'stale', { bumpRevision: true })
		}
	for (const t of pending) {
		const target =
			plan.frozenTargets.find((r) => r.targetId === t.targetId) ??
			invalid('目标不属于冻结清单。')
		if (!stillCurrent(p, plan, target)) invalid('返工依据已改变，请重新预览。')
		if (
			t.inputRef.assetId &&
			unverifiedImageRequests(p, workId).has(t.targetId)
		)
			invalid('这张图还有一次绘制没有结果，请先继续制作。')
		const d = {
			...productionDemand(workId),
			batchId,
			kind: 'batch' as const,
			targetId: randomUUID(),
			inputRef: t.inputRef,
		}
		p.database
			.prepare(
				"UPDATE rework_target SET status='queued',error_ref=NULL,task_id=?,execution_id=? WHERE batch_id=? AND target_id=?",
			)
			.run(d.taskId, d.executionId, batchId, t.targetId)
		requestTask(p, d)
		demands.push(d)
	}
	return demands
}
export function approveBatch(p: DomainProject, proposal: ProposalRecord) {
	const id = p.database
		.prepare(
			'SELECT batch_id FROM rework_batch WHERE work_id=? AND proposal_id=?',
		)
		.get(proposal.workId, proposal.proposalId)?.batch_id
	if (id) return queueTargets(p, proposal.workId, String(id))
}
/** 制片派的活算成返工清单；范围不对时在这里就报出来，不留废卡。 */
export function planDispatch(
	p: DomainProject,
	{
		workId,
		actionKind,
		targetKind,
		targetId,
		reason,
		payload,
	}: Pick<
		ProposalRecord,
		'workId' | 'actionKind' | 'targetKind' | 'targetId'
	> & {
		reason: string
		payload?: {
			affectedTargets?: string[]
			characterIds?: string[]
			missingOnly?: boolean
		}
	},
) {
	const kind = actions.find((a) => a === actionKind)
	if (!kind) return
	if (targetKind === 'work' && targetId !== workId)
		invalid('请填写当前作品的编号。')
	if (kind !== 'repaint' && (payload?.characterIds || payload?.missingOnly))
		invalid('只有重画可以指定角色或只补缺图。')
	let targets = [targetId]
	if (kind === 'resynthesize_volume') {
		if (targetKind !== 'work') invalid('请指定当前作品以重新整理本卷。')
		targets = [(p.store.getWork(workId) ?? invalid('找不到作品。')).volumeId]
	} else if (kind === 'repaint' && targetKind === 'work') {
		targets = p.store
			.listChapters(workId)
			.filter((c) => c.published)
			.map((c) => c.chapterId)
	} else if (kind === 'batch_redraw') {
		if (payload?.affectedTargets?.length) targets = payload.affectedTargets
		if (targetKind === 'asset') {
			if (!targets.includes(targetId)) invalid('重画清单不包含指定的图片。')
		} else if (targetKind !== 'work' || !payload?.affectedTargets?.length)
			invalid('请明确指定要重画的图片。')
	} else if (kind !== 'redraw_character_sprites' && targetKind !== 'chapter') {
		invalid('请指定当前作品中的章节。')
	}
	return preview(p, {
		workId,
		targets,
		reason,
		actionKind: kind,
		...(payload?.characterIds ? { characterIds: payload.characterIds } : {}),
		...(payload?.missingOnly ? { missingOnly: true } : {}),
	})
}
export function dispatchScopeLabel(p: DomainProject, plan: ReworkPreview) {
	return plan.frozenTargets
		.map(({ kind, targetId }) => {
			if (kind === 'volume') return volumeDisplayLabel(targetId)
			if (kind === 'chapter')
				return chapterDisplayLabel(p, plan.workId, targetId)
			return workAssetLabel(p, plan.workId, targetId)
		})
		.join('、')
}
export function freezeLegacy(
	p: DomainProject,
	proposalId: string,
	plan: ReworkPreview,
) {
	createBatch(p, plan, proposalId, proposalId)
	p.database
		.prepare(
			"UPDATE proposal SET decision_kind='execute_batch',summary_json=json_set(summary_json,'$.payload.batchId',?,'$.payload.frozenTargets',json(?)) WHERE proposal_id=?",
		)
		.run(proposalId, JSON.stringify(plan.frozenTargets), proposalId)
}

export const controllers = new Map<string, AbortController>()
export function stopTarget(
	p: DomainProject,
	workId: string,
	executionId: string,
) {
	const row = p.database
		.prepare(
			"UPDATE rework_target SET status='stopped' WHERE work_id=? AND execution_id=? AND status IN ('queued','running') RETURNING task_id",
		)
		.get(workId, executionId)
	if (!row) invalid('所选任务已变化。')
	p.database
		.prepare(
			"UPDATE task_execution SET status='superseded',finished_at=? WHERE work_id=? AND execution_id=? AND status IN ('queued','held','interrupted')",
		)
		.run(Date.now(), workId, executionId)
	return () => controllers.get(String(row.task_id))?.abort()
}
export function stop(p: DomainProject, workId: string, batchId: string) {
	const { batch } = readBatch(p, workId, batchId)
	const abort = p.store.runInTransaction(() =>
		batch.targets
			.filter((t) => t.status === 'running' || t.status === 'queued')
			.map((t) =>
				stopTarget(p, workId, t.executionId ?? invalid('没有可停的执行。')),
			),
	)
	if (!abort.length) invalid('该批没有可以停止的目标。')
	for (const cancel of abort) cancel()
	return readBatch(p, workId, batchId).batch
}
