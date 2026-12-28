import { DomainProjectError } from '../../domain'
import { publishChapter } from '../../domain/publication'
import { checkNameplates } from '../../domain/script'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'
export const publicationHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'publication',
		register(registry, ctx) {
			registry.register('editor.checkNameplates', ({ workId }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					return (await checkNameplates(project, workId)).review
				}),
			)
			registry.register('editor.unifyNameplates', ({ workId, impactRef }) =>
				ctx.runWrapped(async () => {
					const project = await ctx.openProjectForWork(workId)
					const { updates } = await checkNameplates(project, workId, impactRef)
					for (const update of updates)
						ctx.publishWorkEvent(workId, {
							type: 'chapter.changed',
							payload: {
								workId,
								...update,
								revision: String(update.chapterRevision),
								reason: update.publicationId ? 'republish' : 'edit',
							},
						})
					return { updates }
				}),
			)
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
