import { assetUsage, listUsage, workSpend } from '../../usage'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const usageHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'usage',
	register(registry, ctx) {
		registry.register('usage.list', (input) => listUsage(ctx.dataDir, input))
		registry.register('usage.workSpend', (input) =>
			workSpend(ctx.dataDir, input),
		)
		registry.register('usage.assetRefs', async (input) => {
			const { project } = await ctx.editorSessions.editorWork(input.workId)
			return assetUsage(project, input)
		})
	},
}
