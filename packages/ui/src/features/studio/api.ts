import type {
	Command,
	CommandInput,
	EventEnvelope,
} from '@novelive/creator/contract'
export const call = <K extends Command>(command: K, input: CommandInput<K>) =>
	window.novelive.call(command, input).promise
export const readRoles = (workId: string) => call('crew.overview', { workId })
export const onCreatorEvent = (listener: (event: EventEnvelope) => void) =>
	window.novelive.on('event', listener)
export const onCreatorReady = (listener: () => void) =>
	window.novelive.on('creator.ready', listener)
export const thumbnail = (path: string) => window.novelive.resourceUrl(path)
export async function readBoard(workId: string) {
	const input = { workId }
	const [overview, series, flow, preflight, chapters, items, pictures] =
		await Promise.all([
			readRoles(workId),
			call('crew.series', input),
			call('workflow.stage.get', input),
			call('config.preflight', input),
			call('crew.chapters', input),
			call('crew.items', { workId, status: 'open' }),
			call('crew.pictureForecast', input),
		])
	while (chapters.nextCursor) {
		const page = await call('crew.chapters', {
			workId,
			cursor: chapters.nextCursor,
		})
		chapters.rows.push(...page.rows)
		chapters.nextCursor = page.nextCursor
	}
	while (items.nextCursor) {
		const page = await call('crew.items', {
			workId,
			status: 'open',
			cursor: items.nextCursor,
		})
		items.items.push(...page.items)
		items.nextCursor = page.nextCursor
	}
	return {
		overview,
		series,
		stages: flow.stages,
		preflight,
		rows: chapters.rows,
		needs: items.items,
		pictures,
	}
}
export type Board = Awaited<ReturnType<typeof readBoard>>
export type Chapter = Board['rows'][number]
