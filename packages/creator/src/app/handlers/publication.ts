import { DomainProjectError } from '../../domain'
import { publishChapter } from '../../domain/publication'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'
export const publicationHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'publication',
		register(registry, ctx) {
			registry.register('workflow.publication', async (input) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(input.workId)
					const chapter = project.store.getChapter(
						input.workId,
						input.chapterId,
					)
					if (!chapter)
						throw new DomainProjectError('not_found', '找不到这一章。')
					return (await publishChapter(project, chapter, 'inspect')).publication
				}),
			)
		},
	}
