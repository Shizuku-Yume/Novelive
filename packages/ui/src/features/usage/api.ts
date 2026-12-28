import type { CommandInput, CommandOutput } from '@novelive/creator/contract'
export type Filter = CommandInput<'usage.list'>
export type Report = CommandOutput<'usage.list'>
export type Group = Report['groups'][number]
export const bookUsage = (workId: string) =>
	window.novelive.call('crew.bookUsage', { workId }).promise

export function onBookUsageChanged(workId: string, refresh: () => void) {
	const off = window.novelive.on('event', ({ event }) => {
		if (
			(event.type === 'usage.recorded' &&
				(!event.payload.workId || event.payload.workId === workId)) ||
			((event.type === 'bible.changed' ||
				event.type === 'asset.candidatesChanged' ||
				event.type === 'asset.changed' ||
				event.type === 'crew.boardChanged' ||
				event.type === 'chapter.changed') &&
				event.payload.workId === workId)
		)
			refresh()
	})
	const ready = window.novelive.on('creator.ready', refresh)
	return () => {
		off()
		ready()
	}
}
export const report = (filter: Filter) =>
	window.novelive.call('usage.list', filter).promise
export const onRecorded = (refresh: () => void) =>
	window.novelive.on('event', ({ event }) => {
		if (event.type === 'usage.recorded') refresh()
	})
export async function projectIndex() {
	const [library, modelUsage] = await Promise.all([
		window.novelive.call('library.list', {}).promise,
		report({ groupBy: 'model' }),
	])
	return {
		works: library.works.filter((w) => !w.imported),
		models: modelUsage.groups.flatMap((g) => (g.groupKey ? [g.groupKey] : [])),
	}
}
export async function chapters(workId: string) {
	const result = await window.novelive.call('crew.chapters', { workId }).promise
	while (result.nextCursor) {
		const page = await window.novelive.call('crew.chapters', {
			workId,
			cursor: result.nextCursor,
		}).promise
		result.rows.push(...page.rows)
		result.nextCursor = page.nextCursor
	}
	return new Map(result.rows.map((r) => [r.chapterId, r.title]))
}
