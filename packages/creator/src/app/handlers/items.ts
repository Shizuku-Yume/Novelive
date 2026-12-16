import { itemDelta, listItems, readItem } from '../../domain/items'
import type { DomainProject } from '../../domain/project'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export function publishItems(
	ctx: CrewHandlerContext,
	project: DomainProject,
	workId: string,
	after: number,
) {
	const payload = itemDelta(project, workId, after)
	for (const itemId of payload.changedIds)
		ctx.publishAlert(workId, { kind: 'attention', itemId })
	if (payload.seq !== after)
		ctx.publishWorkEvent(workId, { type: 'crew.itemsChanged', payload })
}
export const itemsHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'items',
	register(registry, ctx) {
		registry.register('crew.items', async (input) =>
			ctx.runWrapped(async () =>
				listItems(await ctx.openProjectForWork(input.workId), input),
			),
		)
		registry.register('crew.item', async (input) =>
			ctx.runWrapped(async () =>
				readItem(
					await ctx.openProjectForWork(input.workId),
					input.workId,
					input.itemId,
				),
			),
		)
	},
}
