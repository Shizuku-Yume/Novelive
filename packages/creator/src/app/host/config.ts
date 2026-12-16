import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const configHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'config',
	register(registry, ctx) {
		registry.register('config.get', () => ctx.config.get())
		registry.register('config.update', async (patch) => {
			const value = await ctx.config.update(patch)
			ctx.publishConfigChanged()
			return value
		})
		registry.register('config.reset', async () => {
			const value = await ctx.config.reset()
			ctx.publishConfigChanged()
			return value
		})
		registry.register('config.migrateLegacyProviders', () =>
			ctx.config.migrateLegacyProviders(),
		)
	},
}
