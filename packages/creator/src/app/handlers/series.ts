import { readSeries, renameWork } from '../../domain/series'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'
export const seriesHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'series',
		register(registry, ctx) {
			registry.register('crew.series', ({ workId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					return readSeries(project, workId, (path) =>
						ctx.copyProjectImageToCache(project, path),
					)
				}),
			)
			registry.register(
				'work.rename',
				({ workId, title, expectedOutlineRevision }) =>
					ctx.runWrapped(async () => {
						const project = await ctx.openProjectForWork(workId)
						const result = await renameWork(
							project,
							workId,
							title,
							expectedOutlineRevision,
						)
						await ctx.deps.onWorkRenamed?.(workId, project.root, result.title)
						return result
					}),
			)
		},
	}
