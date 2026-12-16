import type { CommandOutput } from '@novelive/creator/contract'
import { coverImageUrl } from '../../hooks/coverImage'
import { call } from '../studio'

export type Notice =
	CommandOutput<'crew.alerts'>['groups'][number]['pending'][number]
export const list = () => call('crew.alerts', {})
export const markAll = () => call('crew.alert.read', { all: true })
export const workCovers = async () =>
	new Map(
		(await call('library.list', {})).works.map((w) => [
			w.workId,
			coverImageUrl(w.mainVisual),
		]),
	)
export async function locate(
	workId: string,
	alertId: string,
	decisionId?: string,
) {
	const identity = { workId, alertId }
	const [source, library] = await Promise.all([
		decisionId
			? call('crew.decision', { workId, decisionId })
			: call('crew.alert.resolve', identity),
		call('library.list', {}),
	])
	const book = library.works.find((w) => w.workId === workId && !w.imported)
	const receipt = 'decisionId' in source
	const status = receipt ? 'resolved' : source.status
	const route = receipt
		? source.resultRoute
		: (source.resultRoute ?? source.route)
	if (!book || route.workId !== workId) throw new Error('Alert work mismatch')
	const work = {
		...book,
		coverUrl: coverImageUrl(book.mainVisual),
		volumeTitle: book.project?.volumeTitle,
	}
	const item =
		(status === 'pending' ||
			route.view === 'stage' ||
			route.view === 'assets') &&
		route.itemId
			? await call('crew.item', { workId, itemId: route.itemId })
			: undefined
	let ref = status === 'pending' ? item?.decisionRef : undefined
	if (item?.gateId && route.view === 'stage') {
		const canvas = await call('canvas.get', {
			workId,
			itemId: item.itemId,
			partId: receipt ? source.partId : undefined,
		})
		const proposalId =
			route.proposalId ?? (!receipt ? source.route.proposalId : undefined)
		ref = canvas.requiredParts?.find(
			(part) => proposalId && part.proposalId === proposalId,
		)?.decisionRef
	}
	if (!receipt) await call('crew.alert.read', identity)
	return { status, route, work, item, ref, hasResult: !!source.resultRoute }
}
