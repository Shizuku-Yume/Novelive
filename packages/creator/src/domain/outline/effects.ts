import { ExecutionStore } from '../execution'
import type { DomainProject } from '../project'
import type { structuralChanges } from './changes'
import { type Entry, outlineConflict } from './read'

function predecessors(chapters: Entry[]) {
	const previous = new Map<string, string | undefined>()
	let prior: string | undefined
	for (const c of chapters) {
		if (!c.participatesInAdaptation) continue
		previous.set(c.chapterId, prior)
		prior = c.chapterId
	}
	return previous
}

export function sourceChanged(old: Entry, next: Entry) {
	return (
		old.paragraphs.length !== next.paragraphs.length ||
		old.paragraphs.some((p, i) => p.anchorId !== next.paragraphs[i].anchorId)
	)
}

export type OutlinePlan = {
	before: Entry[]
	after: Entry[]
	redirects: ReturnType<typeof structuralChanges>
	title: string
	effects: ReturnType<typeof chapterEffects>
	assetRoutes: Map<
		string,
		{ originalId: string; actualId: string; sceneId: string }[]
	>
}

// 只比较整批操作后的实际布局。合并再拆开时，中间的章不是原目标，
// 同一原章的后继也只能是最终持有其原段的章。
export function chapterEffects(
	before: Entry[],
	after: Entry[],
	redirects: OutlinePlan['redirects'],
) {
	const was = predecessors(before),
		now = predecessors(after)
	const present = new Map(after.map((c) => [c.chapterId, c]))
	const originals = new Set(before.map((c) => c.chapterId))
	for (const id of redirects.keys())
		if (!originals.has(id)) redirects.delete(id)
	const owner = new Map<number, string>()
	for (const c of after)
		for (const p of c.paragraphs) owner.set(p.anchorId, c.chapterId)
	return before.flatMap((old) => {
		const id = old.chapterId
		const next = present.get(id)
		const structural = !next || sourceChanged(old, next)
		const participation =
			!!next && old.participatesInAdaptation !== next.participatesInAdaptation
		const predecessor = was.get(id)
		const continuity = predecessor !== undefined && predecessor !== now.get(id)
		const redirect = redirects.get(id)
		if (!structural) redirects.delete(id)
		else {
			if (next) next.revision = old.revision + 1
			if (redirect && old.paragraphs.length)
				redirect.successorIds = [
					...new Set(
						old.paragraphs.flatMap((p) => owner.get(p.anchorId) ?? []),
					),
				]
		}
		if (
			!structural &&
			!participation &&
			!continuity &&
			old.seq === next?.seq &&
			old.volumeId === next.volumeId
		)
			return []
		return [
			{
				old,
				structural,
				participation,
				predecessor: continuity ? predecessor : undefined,
			},
		]
	})
}

export function checkProduction(
	project: DomainProject,
	workId: string,
	plan: OutlinePlan,
	reviewed: boolean,
) {
	const changed = new Set(plan.effects.map(({ old }) => old.chapterId))
	if (!changed.size) return []
	const db = project.database
	const steps = db
		.prepare(
			`SELECT DISTINCT scope_id FROM workflow_step_state WHERE work_id=? AND status IN ('running','waiting','completed')`,
		)
		.all(workId)
	const tasks = db
		.prepare(`SELECT execution_id, json_extract(input_ref,'$.chapterId') AS chapter_id, status
 FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','held','running','delivered') ORDER BY rowid`)
		.all(workId)
		.filter((t) => changed.has(String(t.chapter_id)))
	if (
		!reviewed &&
		(plan.effects.some(
			({ old }) => old.published || old.status !== 'pending',
		) ||
			steps.some((s) => changed.has(String(s.scope_id))) ||
			tasks.length)
	)
		outlineConflict('本章已有制作记录，请先预览改编范围变化的影响。')
	const store = new ExecutionStore(project)
	const move = new Set(
		plan.effects
			.filter((e) => e.structural || e.participation)
			.map((e) => e.old.chapterId),
	)
	return tasks
		.filter(
			(t) =>
				move.has(String(t.chapter_id)) &&
				(t.status === 'queued' || t.status === 'held'),
		)
		.map((t) => store.get(String(t.execution_id)))
}
