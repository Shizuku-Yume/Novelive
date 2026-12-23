import { listAssetCandidates } from '../../domain/assets'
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
			ctx.runWrapped(async () => {
				const project = await ctx.openProjectForWork(input.workId)
				const page = listItems(project, input)
				const items = await Promise.all(
					page.items.map(async (item) => {
						const { assetId } = item.target
						const latest =
							assetId &&
							listAssetCandidates(project, item.workId, assetId).at(-1)
						const cachePath =
							latest &&
							(await ctx.copyProjectImageToCache(project, latest.filePath))
						if (!cachePath) return item
						const kind = project.store.getAsset(item.workId, assetId)?.kind
						return {
							...item,
							picture: {
								cachePath,
								portrait: kind === 'character' || kind === 'expression',
							},
						}
					}),
				)
				return { ...page, items }
			}),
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
