import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import type { Impact, ReworkPreview } from '../../contract/rework'
import type { OutlinePlan } from '../outline'
import type { DomainProject } from '../project'
import { digest, invalid, preview, scope } from '../rework'

type Entry = OutlinePlan['before'][number]

// 已写入的逐段出处以锚点为准。编剧的正式场次则由 NVS 的 source 范围记录。
// 仅移动尾段时，留在原章的整场及用图不因此进入重画范围。
async function affectedScenes(
	p: DomainProject,
	old: Entry,
	sceneIds: string[],
	owner: Map<number, string>,
	participation: boolean,
) {
	const moved = new Map<string, string>()
	const route = (sceneId: string, anchorId: number) => {
		const id = owner.get(anchorId)
		if (id && id !== old.chapterId && !moved.has(sceneId))
			moved.set(sceneId, id)
	}
	if (old.paragraphs.some((r) => owner.get(r.anchorId) !== old.chapterId)) {
		const indexed = p.database
			.prepare(
				'SELECT scene_id,anchor_id FROM scene_source WHERE work_id=? AND chapter_id=? ORDER BY anchor_id',
			)
			.all(old.workId, old.chapterId)
		if (indexed.length)
			for (const row of indexed)
				route(String(row.scene_id), Number(row.anchor_id))
		else {
			const positions = new Map(old.paragraphs.map((r, i) => [r.id, i]))
			for (const id of sceneIds) {
				const script = (await p.readFile(projectFiles.scene(old, id))).toString(
					'utf8',
				)
				const { source } =
					parseScript(script).scenes[0] ?? invalid('找不到场次的原段出处。')
				const start = positions.get(source.from),
					end = positions.get(source.to)
				if (start === undefined || end === undefined)
					invalid('场次出处已改变，请核对章节。')
				for (const paragraph of old.paragraphs.slice(start, end + 1))
					route(id, paragraph.anchorId)
			}
		}
	}
	if (participation)
		for (const id of sceneIds) if (!moved.has(id)) moved.set(id, old.chapterId)
	return moved
}

async function measure(p: DomainProject, impact: Impact, plan: OutlinePlan) {
	const { workId } = impact
	const used = new Map<string, unknown>()
	for (const session of p.store.listSessions(workId, {
		role: 'writer',
		anchorKind: 'chapter',
	}))
		if (session.progress?.validatedOutputRef)
			used.set(session.anchorId, session.progress.contextChapterId)
	const changed = new Set<string>()
	const stepsFor = p.database.prepare(
		"SELECT step_id FROM workflow_step_state WHERE work_id=? AND scope_id=? AND status='completed' ORDER BY step_id",
	)
	const affected = new Map<string, Map<string, string>>()
	const owner = new Map<number, string>()
	for (const c of plan.after)
		for (const r of c.paragraphs) owner.set(r.anchorId, c.chapterId)
	for (const { old, structural, participation, predecessor } of plan.effects) {
		const { chapterId, volumeId } = old
		const continuity =
			predecessor !== undefined && used.get(chapterId) === predecessor
		if (!structural && !participation && !continuity) continue
		changed.add(chapterId)
		const steps = new Set<string>()
		if (continuity) steps.add('continuity')
		if (structural || participation) {
			for (const row of stepsFor.all(workId, chapterId))
				steps.add(String(row.step_id))
			const chapter = await p.readOptional(
				projectFiles.chapter({ workId, volumeId, chapterId }),
			)
			const scenes = chapter?.sceneIds ?? []
			if (scenes.length) steps.add('chapter_write')
			if (old.published) steps.add('chapter_publish')
			const routes = await affectedScenes(p, old, scenes, owner, participation)
			impact.sceneIds.push(...routes.keys())
			if (routes.size) affected.set(chapterId, routes)
		}
		const successors = plan.redirects.get(chapterId)?.successorIds
		for (const actualId of successors ?? [chapterId]) {
			if (successors)
				impact.successorMap.push({
					originalId: chapterId,
					successorId: actualId,
				})
			if (structural || steps.size || old.status !== 'pending')
				impact.targets.push({
					originalId: chapterId,
					actualId,
					status: old.status,
					steps: [...steps],
					inputRef: {
						chapterId,
						inputChapterRevision: old.revision,
						upstreamResultRefs: [],
					},
				})
		}
	}
	impact.sceneIds = [...new Set(impact.sceneIds)]
	if (affected.size) {
		const refs = scope(p, { workId, chapterIds: [...affected.keys()] })
		for (const t of refs.targets) {
			const hit = (u: (typeof t.uses)[number]) =>
				affected.get(u.chapterId)?.has(u.sceneId)
			const routes = t.uses.flatMap((u) => {
				const actualId = affected.get(u.chapterId)?.get(u.sceneId)
				return actualId
					? [{ originalId: u.chapterId, sceneId: u.sceneId, actualId }]
					: []
			})
			if (!routes.length) continue
			plan.assetRoutes.set(t.targetId, routes)
			impact.assetIds.push(t.targetId)
			const uses = [...t.sharedUses, ...t.uses.filter((u) => !hit(u))]
			if (uses.length) impact.sharedUses.push({ assetId: t.targetId, uses })
		}
	}
	return changed
}

// 返工范围由旧演出用图或原章归属确定；只重新冻结本次执行的输入。
// 历史批次、共享图其他使用处和已发布画面不随之改写。
function bindImages(own: OutlinePlan, batch: ReworkPreview, original?: string) {
	const { previewRef: _, ...next } = batch
	for (const t of next.frozenTargets) {
		const routes = own.assetRoutes.get(t.targetId)
		const route = routes?.find((r) => !original || r.originalId === original)
		const old = original ?? route?.originalId ?? t.inputRef.chapterId
		if (!old) continue
		const ids = route
			? [route.actualId]
			: (own.redirects.get(old)?.successorIds ?? [old])
		const current =
			own.after.find(
				(c) => c.participatesInAdaptation && ids.includes(c.chapterId),
			) ?? invalid('所选画面没有参与改编的后继章。')
		t.inputRef = {
			...t.inputRef,
			chapterId: current.chapterId,
			inputChapterRevision: current.revision,
		}
		const selected = (u: (typeof t.uses)[number]) =>
			u.chapterId === old && (!route || u.sceneId === route.sceneId)
		t.sharedUses.push(...t.uses.filter((u) => !selected(u)))
		t.uses = t.uses.filter(selected)
	}
	next.impact = [
		...new Set(
			next.frozenTargets.flatMap((t) => [
				...(t.inputRef.chapterId ? [t.inputRef.chapterId] : []),
				...t.sharedUses.map((u) => u.chapterId),
			]),
		),
	]
	return { ...next, previewRef: digest(next) }
}

// 以最终持有原段的章为单位合并已交付步骤。衔接的消费者是编剧，
// 图片只走明确选中的重画清单，参与开关本身不要求重做剧本。
export const outlineActions: Record<string, ReworkPreview['actionKind']> = {
	chapter_write: 'redo_chapter',
	chapter_review: 're_review_chapter',
	chapter_direct: 'restage_chapter',
}
type Delivery = { steps: Set<string>; reasons: Set<string> }
const reason = '按已确认的目录和新原段归属重做本章。'
function delivered(own: OutlinePlan, impact: Impact) {
	const work = new Map<string, Delivery>()
	const structural = new Set(
		own.effects.filter((e) => e.structural).map((e) => e.old.chapterId),
	)
	for (const { originalId, actualId, steps } of impact.targets) {
		const next = work.get(actualId) ?? {
			steps: new Set<string>(),
			reasons: new Set([reason]),
		}
		if (steps.includes('continuity')) next.steps.add('chapter_write')
		if (structural.has(originalId))
			for (const step of steps) next.steps.add(step)
		if (next.steps.size) work.set(actualId, next)
	}
	return work
}

// 同一后继的排队返工和本次重做不可各排一份，否则写稿后下一份会拿到过期修订。
function absorb(
	work: Map<string, Delivery>,
	chapterId: string,
	plan: ReworkPreview,
) {
	const job = work.get(chapterId)
	if (plan.frozenTargets[0].kind === 'outline') {
		const next = job ?? { steps: new Set<string>(), reasons: new Set<string>() }
		for (const step of plan.impact) next.steps.add(step)
		for (const line of plan.reason.split('\n')) next.reasons.add(line)
		work.set(chapterId, next)
		return true
	}
	if (
		!job ||
		![...job.steps].some((step) => outlineActions[step] === plan.actionKind)
	)
		return false
	job.reasons.add(plan.reason)
	return true
}

function deliveryPlan(
	p: DomainProject,
	workId: string,
	chapterId: string,
	{ steps, reasons }: Delivery,
) {
	const impact = [...Object.keys(outlineActions), 'chapter_publish'].filter(
		(step) => steps.has(step),
	)
	if (!impact.length) return
	const { previewRef: _, ...next } = preview(p, {
		workId,
		actionKind: 'redo_chapter',
		targets: [chapterId],
		reason: [...reasons].join('\n'),
	})
	next.frozenTargets[0].kind = 'outline'
	next.impact = impact
	next.usageRef.turns =
		impact.filter((s) => s !== 'chapter_publish').length +
		Number(steps.has('chapter_write'))
	return { ...next, previewRef: digest(next) }
}

export const outlineImpact = {
	measure,
	bindImages,
	delivered,
	absorb,
	deliveryPlan,
}
