import {
	importMusic,
	listMusic,
	removeMusic,
	updateMusic,
} from '../../domain/music'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const musicHandlerModule: CapabilityHandlerModule<CrewHandlerContext> = {
	capability: 'music',
	register(registry, ctx) {
		registry.register('music.list', ({ workId }) =>
			ctx.runWrapped(async () =>
				listMusic(await ctx.openProjectForWork(workId), workId),
			),
		)
		registry.register('music.import', (input, signal) =>
			ctx.runWrapped(async () =>
				importMusic(await ctx.openProjectForWork(input.workId), input, signal),
			),
		)
		registry.register('music.update', (input) =>
			ctx.runWrapped(async () =>
				updateMusic(await ctx.openProjectForWork(input.workId), input),
			),
		)
		registry.register('music.remove', (input) =>
			ctx.runWrapped(async () =>
				removeMusic(await ctx.openProjectForWork(input.workId), input),
			),
		)
	},
}
