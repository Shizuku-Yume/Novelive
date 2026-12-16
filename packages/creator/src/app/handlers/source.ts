import { DomainProjectError } from '../../domain/project'
import {
	captureCitation,
	readSourcePage,
	resolveCitation,
} from '../../domain/source'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const sourceHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'source',
		register(registry, ctx) {
			const projectFor = async (workId: string) => {
				const project = await ctx.openProjectForWork(workId)
				if (!project.store.getWork(workId))
					throw new DomainProjectError('not_found', '找不到作品', workId)
				return project
			}
			registry.register('source.captureCitation', (input) =>
				ctx.runWrapped(async () => {
					const project = await projectFor(input.workId)
					return captureCitation(project.database, input)
				}),
			)
			registry.register('source.resolveCitation', (input) =>
				ctx.runWrapped(async () => {
					const project = await projectFor(input.workId)
					return resolveCitation(project.database, input)
				}),
			)
			registry.register('bibleAssets.sourcePage', (input) =>
				ctx.runWrapped(async () => {
					const project = await projectFor(input.workId)
					const page = readSourcePage(project.database, input)
					for (const item of page.items) {
						for (const image of item.images) {
							const path = await ctx.copyProjectImageToCache(
								project,
								image.contentRef.path,
							)
							if (path) image.cachePath = path
						}
					}
					return page
				}),
			)
		},
	}
