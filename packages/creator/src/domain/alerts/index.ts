import { createHash } from 'node:crypto'
import type {
	AlertEntry,
	AlertResolution,
	CrewAlertEvent,
} from '../../contract/alerts'
import type { CrewItem } from '../../contract/items'
import type { Route } from '../../contract/routes'
import { chapterHeading } from '../assets'
import { decisionRefFor, openItemIds, readItem } from '../items'
import { type DomainProject, DomainProjectError } from '../project'
import { currentPublicationId } from '../publication'

type Payload = CrewAlertEvent['payload']
export type AlertRequest = {
	kind: Payload['kind']
	itemId?: string
	proposalId?: string
	chapterId?: string
	summary?: string
	title?: string
	cardId?: string
}

interface Delivery {
	alert_id: string
	work_id: string
	item_id: string | null
	kind: Payload['kind']
	source_revision: string
	route: string
	created_at: number
	read_at: number | null
}
function itemRoute(project: DomainProject, item: CrewItem): Route {
	const { ownerRoute: route, sessionId, chapterId, proposalId, target } = item
	const session = sessionId ? project.store.getSession(sessionId) : undefined
	const sceneId =
		target.sceneId ??
		(target.kind === 'rewrite' || target.kind === 'scene'
			? target.id
			: undefined)
	const assetId =
		target.assetId ??
		(target.kind === 'candidates' || target.kind === 'asset'
			? target.id
			: undefined)
	const focus =
		route.focus ??
		(sceneId
			? {
					kind: 'scene' as const,
					id: sceneId,
					sceneId,
					chapterId,
				}
			: assetId
				? {
						kind: 'asset' as const,
						id: assetId,
						assetId,
					}
				: chapterId
					? { kind: 'chapter' as const, id: chapterId, chapterId }
					: undefined)
	let cardId = route.cardId ?? proposalId
	if (!cardId && session && item.sourceKind === 'request') {
		const tail = project.store
			.listSessionEntries(session.sessionId)
			.findLast(
				(entry) =>
					entry.kind === 'card' && entry.content.format === 'ui-card-v1',
			)
		const card = tail?.content.card as
			| { kind?: string; cardId?: string }
			| undefined
		if (card?.kind === 'error') cardId = card.cardId
	}
	return {
		...route,
		workId: item.workId,
		itemId: item.itemId,
		...(session
			? {
					role: session.role,
					sessionId: session.sessionId,
					anchorId: session.anchorId,
					anchorKind: session.anchorKind,
				}
			: {}),
		...(proposalId ? { proposalId } : {}),
		...(cardId ? { cardId } : {}),
		...(!session && item.sourceKind === 'rewrite'
			? { role: 'writer' as const }
			: {}),
		...(!session && item.sourceKind === 'candidates'
			? { role: 'painter' as const }
			: {}),
		...(focus ? { focus } : {}),
		...(chapterId ? { chapterId } : {}),
	}
}

function publishTarget(
	project: DomainProject,
	workId: string,
	chapterId?: string,
): Route | undefined {
	const chapter = project.store
		.listChapters(workId)
		.reverse()
		.find(
			(c) =>
				(!chapterId || c.chapterId === chapterId) &&
				currentPublicationId(project, workId, c.chapterId),
		)
	if (!chapter) return
	const id = currentPublicationId(project, workId, chapter.chapterId)
	if (!id) return
	return {
		workId,
		view: 'play',
		...(chapterId ? { chapterId } : {}),
		publicationRef: {
			workId,
			chapterId: chapter.chapterId,
			publicationId: id,
			chapterRevision: chapter.revision,
		},
	}
}

// Delivery identity is scoped to the particular decision/attempt/publication,
// never just the work, gate or reusable item id.
export function deliverAlerts(
	project: DomainProject,
	workId: string,
	input: AlertRequest,
): Payload[] {
	const targets: Array<{
		route: Route
		kind: Payload['kind']
		sourceRevision: string | number
		item?: CrewItem
	}> = []
	if (input.kind === 'chapter_ready' || input.kind === 'work_done') {
		const route = publishTarget(project, workId, input.chapterId)
		if (route?.publicationRef)
			targets.push({
				route,
				kind: input.kind,
				sourceRevision: route.publicationRef.chapterRevision,
			})
	} else {
		const itemId =
			input.itemId ??
			(input.proposalId
				? decisionRefFor(project, workId, input.proposalId)?.itemId
				: undefined)
		const ids = itemId ? [itemId] : openItemIds(project, workId)
		for (const id of ids) {
			const item = readItem(project, workId, id)
			if (
				item.status !== 'open' ||
				(input.proposalId && item.proposalId !== input.proposalId)
			)
				continue
			const kind =
				item.decisionRef ||
				['gate', 'proposal', 'rewrite', 'candidates'].includes(item.sourceKind)
					? 'confirm'
					: 'attention'
			const route = itemRoute(project, item)
			if (input.cardId) route.cardId = input.cardId
			targets.push({
				item,
				route,
				kind,
				sourceRevision:
					item.decisionRef?.resultRevision ?? item.target.revision,
			})
		}
	}
	const delivered: Payload[] = []
	for (const { kind, route, item, sourceRevision } of targets) {
		const alertId = createHash('sha256')
			.update(
				JSON.stringify([
					workId,
					kind,
					route.itemId,
					route.proposalId,
					item?.failedAttemptId,
					sourceRevision,
					route.publicationRef?.publicationId,
				]),
			)
			.digest('hex')
		const createdAt = Date.now()
		const { changes } = project.database
			.prepare(`INSERT INTO crew_alert(alert_id,work_id,item_id,source_revision,kind,route,created_at)
			VALUES(?,?,?,?,?,?,?) ON CONFLICT(alert_id) DO NOTHING`)
			.run(
				alertId,
				workId,
				item?.itemId ?? null,
				JSON.stringify(sourceRevision),
				kind,
				JSON.stringify(route),
				createdAt,
			)
		if (!changes) continue
		const row = delivery(project, workId, alertId)
		const base = projectAlert(project, row)
		const {
			status: _status,
			readAt: _read,
			resultRoute: _result,
			...fields
		} = base
		const details = {
			...fields,
			summary: input.summary ?? fields.summary,
			title: input.title ?? fields.title,
		}
		if (kind === 'confirm' || kind === 'attention') {
			if (!item) throw new Error('通知缺少对应事项。')
			delivered.push({ ...details, kind, itemId: item.itemId })
		} else delivered.push({ ...details, kind })
	}
	return delivered
}

function delivery(project: DomainProject, workId: string, alertId: string) {
	const row = project.database
		.prepare('SELECT * FROM crew_alert WHERE work_id=? AND alert_id=?')
		.get(workId, alertId) as unknown as Delivery | undefined
	if (!row) throw new DomainProjectError('not_found', '找不到本作品的通知。')
	return row
}
function resolve(
	project: DomainProject,
	row: Delivery,
	item: CrewItem | undefined,
	route: Route,
	sourceRevision: string | number,
): AlertResolution {
	const workId = row.work_id
	const result: Route = {
		workId,
		view: 'result',
		...(row.item_id ? { itemId: row.item_id } : {}),
		...(route.proposalId ? { proposalId: route.proposalId } : {}),
		...(route.publicationRef ? { publicationRef: route.publicationRef } : {}),
	}
	const publication = route.publicationRef
	if (publication)
		return currentPublicationId(project, workId, publication.chapterId) ===
			publication.publicationId
			? { status: 'published', route }
			: { status: 'expired', route: result }
	if (!item) return { status: 'expired', route: result }
	const proposal = route.proposalId
		? project.store.getProposal(route.proposalId)
		: undefined
	const replaced =
		item.status === 'superseded' ||
		item.supersededBy ||
		(item.proposalId && item.proposalId !== route.proposalId)
	const activeRevision =
		item.decisionRef?.resultRevision ?? item.target.revision
	if (proposal?.status === 'rejected')
		return { status: 'cancelled', route: result }
	if (
		proposal?.status === 'expired' ||
		proposal?.status === 'conflict' ||
		(route.proposalId && !proposal)
	)
		return { status: 'expired', route: result }
	if (replaced || (item.status === 'open' && sourceRevision !== activeRevision))
		return { status: 'superseded', route: result }
	if (item.status === 'open' && (!proposal || proposal.status === 'pending'))
		return { status: 'pending', route }
	if (
		item.status === 'in_progress' &&
		(!proposal || proposal.status === 'approved')
	)
		return { status: 'in_progress', route: result }
	const valid =
		item.resultRoute?.workId === workId &&
		(!item.resultRoute.proposalId ||
			item.resultRoute.proposalId === route.proposalId)
	return {
		status: 'resolved',
		route: result,
		...(valid ? { resultRoute: item.resultRoute } : {}),
	}
}

function projectAlert(project: DomainProject, row: Delivery): AlertEntry {
	const { work_id: workId, item_id: itemId, kind } = row
	const route = JSON.parse(row.route) as Route
	const sourceRevision = JSON.parse(row.source_revision) as number | string
	const item =
		itemId &&
		project.database
			.prepare('SELECT 1 FROM crew_item WHERE work_id=? AND item_id=?')
			.get(workId, itemId)
			? readItem(project, workId, itemId)
			: undefined
	const resolution = resolve(project, row, item, route, sourceRevision)
	const chapterId = route.chapterId ?? route.focus?.chapterId
	const chapter = chapterId
		? project.store.getChapter(workId, chapterId)
		: undefined
	const stepId = item?.gateId
		? project.database
				.prepare(
					'SELECT step_id FROM workflow_gate WHERE work_id=? AND gate_id=?',
				)
				.get(workId, item.gateId)?.step_id
		: undefined
	const proposal = route.proposalId
		? project.store.getProposal(route.proposalId)
		: undefined
	const summary =
		kind === 'chapter_ready'
			? `${chapter ? chapterHeading(chapter) : '新章节'}已发布，可以前往游玩。`
			: kind === 'work_done'
				? '全部章节制作完成。'
				: String(
						proposal?.summary.summary ??
							proposal?.summary.title ??
							item?.reason ??
							'原事项已失效。',
					)
	return {
		workId,
		alertId: row.alert_id,
		...(itemId ? { itemId } : {}),
		kind,
		createdAt: row.created_at,
		readAt: row.read_at,
		title: project.store.getWork(workId)?.title,
		summary,
		sourceRevision,
		...resolution,
		role: route.role,
		sessionId: route.sessionId,
		anchorKind: route.anchorKind,
		anchorId: route.anchorId,
		cardId: route.cardId,
		proposalId: route.proposalId,
		chapterId,
		chapterTitle: chapter?.title,
		assetId: route.focus?.assetId,
		sceneId: route.focus?.sceneId,
		stepId: stepId ? String(stepId) : item?.sourceKind,
	}
}
export function resolveAlert(
	project: DomainProject,
	workId: string,
	alertId: string,
): AlertResolution {
	const { status, route, resultRoute } = projectAlert(
		project,
		delivery(project, workId, alertId),
	)
	return { status, route, ...(resultRoute ? { resultRoute } : {}) }
}
export function listAlerts(
	project: DomainProject,
	workId: string,
): AlertEntry[] {
	const rows = project.database
		.prepare(
			'SELECT * FROM crew_alert WHERE work_id=? ORDER BY created_at DESC,rowid DESC',
		)
		.all(workId) as unknown as Delivery[]
	return rows.map((row) => projectAlert(project, row))
}
export function markRead(
	project: DomainProject,
	workId: string,
	ids: string[],
	now: number,
) {
	const update = project.database.prepare(
		'UPDATE crew_alert SET read_at=? WHERE work_id=? AND alert_id=? AND read_at IS NULL',
	)
	return project.store.runInTransaction(() =>
		ids.reduce((n, id) => n + Number(update.run(now, workId, id).changes), 0),
	)
}
