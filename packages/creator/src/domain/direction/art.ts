import { randomUUID } from 'node:crypto'
import { arr, obj, type Static, str } from '@earendil-works/pi-schema'
import { assetId, entityId, lineId, workId } from '@novelive/format/model'
import {
	type DirectionArt,
	type DirectionRequest,
	type DirectionSaved,
	directionArtPlanSchema,
} from '../../contract/direction'
import { decideAssetCandidateTarget, getAssetCandidate } from '../assets'
import {
	commitDomainWrite,
	contentRevision,
	type DomainProject,
	DomainProjectError,
	withResourceLock,
} from '../project'

const entry = obj({
	workId,
	chapterId: entityId,
	planId: entityId,
	plan: directionArtPlanSchema,
	lines: arr(lineId),
	painter: str(),
	references: arr(obj({ assetId, revision: str() })),
	paused: arr(assetId),
	authorization: str(),
})
const schema = arr(entry)
export type ArtEntry = Static<typeof entry>
type Chapter = Pick<DirectionRequest, 'workId' | 'chapterId'>
export type Binding = Chapter & Pick<DirectionArt, 'planId' | 'revision'>
type Cache = (path: string) => Promise<string | undefined>
const file = ({ workId, chapterId }: Chapter) => ({
	path: `source/direction/${workId}/${chapterId}.json`,
	schema,
})

// Unconfirmed proposals live only in this editor session. The durable document
// contains no draft text, image paths or provider payloads.
const pending = new WeakMap<DomainProject, Map<string, ArtEntry>>()
export function rememberArt(project: DomainProject, item: ArtEntry) {
	let items = pending.get(project)
	if (!items) {
		items = new Map()
		pending.set(project, items)
	}
	items.set(item.planId, item)
}

export function staleArt(): never {
	throw new DomainProjectError(
		'conflict',
		'选段、剧本、图片或绘图设置已改变，请重新安排并确认。',
	)
}

export async function startedArt(project: DomainProject, chapter: Chapter) {
	const entries = (await project.readOptional(file(chapter))) ?? []
	if (
		entries.some(
			(e) => e.workId !== chapter.workId || e.chapterId !== chapter.chapterId,
		)
	)
		staleArt()
	return entries
}

export function artTask(item: ArtEntry, id: string) {
	return `sample:${contentRevision([item.workId, item.chapterId, item.planId, id])}`
}

interface ArtReceipt {
	requestKey: string
	state: string
	executionId: string
	approved: number | null
	resultRef: string | null
}
interface ArtProjection {
	saved: DirectionSaved
	rows: {
		last: ArtReceipt | undefined
		target: DirectionArt['targets'][number]
	}[]
}

// A failed redraw must not hide the last picture that was actually delivered.
export function artReceipt(project: DomainProject, item: ArtEntry, id: string) {
	return project.database
		.prepare(`SELECT r.request_key AS requestKey, r.state, r.execution_id AS executionId,
		r.retry_approved_at AS approved, r.result_ref AS resultRef
		FROM model_request r JOIN task_execution e USING(execution_id)
		WHERE e.work_id=? AND e.task_id=? AND r.target_id=? ORDER BY r.rowid DESC`)
		.all(item.workId, artTask(item, id), id) as unknown as ArtReceipt[]
}

export async function projectArt(
	project: DomainProject,
	item: ArtEntry,
	cache: Cache,
): Promise<ArtProjection> {
	const { plan, planId, workId } = item
	const rows = await Promise.all(
		plan.needArt.map(async ({ assetId }) => {
			const receipts = artReceipt(project, item, assetId)
			const last = receipts[0]
			const delivered = receipts.find((r) => r.state === 'delivered')
			const candidate =
				delivered?.resultRef &&
				getAssetCandidate(project, delivered.resultRef, 'sample')
			const target: DirectionArt['targets'][number] = {
				assetId,
				status: 'missing',
			}
			if (
				candidate &&
				candidate.state === 'pending' &&
				candidate.workId === workId &&
				candidate.assetId === assetId &&
				candidate.targetRevision === 0
			) {
				const path = await cache(candidate.filePath)
				if (path) {
					target.cachePath = path
					target.candidateId = candidate.candidateId
					target.status = 'ready'
				}
			}
			if (project.locks.isLocked(artTask(item, assetId)))
				target.status = 'drawing'
			else if (last && !['delivered', 'rejected'].includes(last.state)) {
				if (target.candidateId) target.message = 'redraw_unknown'
				else target.status = 'unknown'
			} else if (delivered && !target.candidateId) target.status = 'changed'
			else if (item.paused.includes(assetId) || last?.state === 'rejected') {
				if (!target.candidateId) target.status = 'failed'
				if (item.paused.includes(assetId))
					target.message = 'insufficient_balance'
				else if (target.candidateId) target.message = 'redraw_failed'
			}
			return { last, target }
		}),
	)
	// cachePath is the content-addressed editor copy, not a project path.
	const revision = contentRevision([item, rows])
	const saved: DirectionSaved = {
		...plan,
		art: { planId, revision, targets: rows.map((r) => r.target) },
	}
	return { saved, rows }
}

// Only short document edits take the chapter lock. In particular polling and
// unrelated selections never have to wait for an image provider.
export function editArt<T>(
	project: DomainProject,
	input: Binding,
	cache: Cache,
	apply: (
		state: ArtProjection & {
			item: ArtEntry
			started: boolean
			store: (next: ArtEntry, signal?: AbortSignal) => Promise<void>
			dismiss: (signal: AbortSignal) => Promise<void>
			finish: (
				ids: string[],
			) => Promise<readonly (readonly [string, string | null])[]>
		},
	) => Promise<T>,
) {
	const doc = file(input)
	return withResourceLock(project, doc.path, async () => {
		const entries = await startedArt(project, input)
		const index = entries.findIndex((e) => e.planId === input.planId)
		const items = pending.get(project)
		const item = entries[index] ?? items?.get(input.planId) ?? staleArt()
		if (input.workId !== item.workId || input.chapterId !== item.chapterId)
			staleArt()
		const state = await projectArt(project, item, cache)
		if (state.saved.art.revision !== input.revision) staleArt()
		const without = entries.filter((e) => e.planId !== item.planId)
		const changes = (remaining: ArtEntry[]) =>
			[
				[
					doc.path,
					remaining.length
						? `${JSON.stringify(remaining, null, '\t')}\n`
						: null,
				],
			] as const
		return apply({
			...state,
			item,
			started: index >= 0,
			async store(next, signal) {
				await project.write(doc, [...without, next], signal)
				items?.delete(item.planId)
			},
			async dismiss(signal) {
				signal.throwIfAborted()
				if (index < 0) {
					items?.delete(item.planId)
					return
				}
				await commitDomainWrite(project, {
					signal,
					files: changes(without),
					record() {
						for (const { assetId } of item.plan.needArt) {
							for (const r of artReceipt(project, item, assetId)) {
								if (r.state !== 'delivered' || !r.resultRef) continue
								const c = getAssetCandidate(project, r.resultRef, 'sample')
								if (
									c?.state === 'pending' &&
									c.workId === item.workId &&
									c.assetId === assetId
								)
									decideAssetCandidateTarget(
										project,
										c.workId,
										c.groupId,
										assetId,
										'abandoned',
										undefined,
										'sample',
									)
							}
						}
					},
				})
			},
			async finish(ids) {
				if (index < 0) staleArt()
				const keep = (n: { assetId: string }) => !ids.includes(n.assetId)
				const needArt = item.plan.needArt.filter(keep)
				if (needArt.length) {
					const groups = item.plan.groups.filter(
						(g) => g.artId && !ids.includes(g.artId),
					)
					without.push({
						...item,
						plan: { ...item.plan, needArt, groups },
						references: item.references.filter(keep),
						paused: item.paused.filter((id) => !ids.includes(id)),
					})
				}
				return changes(without)
			},
		})
	})
}

export function markPaused(project: DomainProject, item: ArtEntry, id: string) {
	const doc = file(item)
	return withResourceLock(project, doc.path, async () => {
		const entries = await startedArt(project, item)
		const match =
			entries.find((e) => e.authorization === item.authorization) ?? staleArt()
		match.paused.push(id)
		await project.write(doc, entries)
		return match
	})
}

export function authorizeArt(item: ArtEntry, ids: string[]): ArtEntry {
	return {
		...item,
		authorization: randomUUID(),
		paused: item.paused.filter((id) => !ids.includes(id)),
	}
}
