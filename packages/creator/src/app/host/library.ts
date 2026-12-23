import {
	deleteLibraryProject,
	listLibrary,
	openLibraryProjects,
	relocateLibraryBinding,
	removeLibraryBinding,
} from '../../project'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const libraryHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'library',
	register(registry, ctx) {
		registry.register('library.list', async () => listLibrary(ctx.dataDir))

		registry.register('library.relocate', async ({ workId, directory }) => {
			// 校验先行：目标文件夹确实装着这部作品才动内存里的会话与绑定。
			const relocated = await relocateLibraryBinding(
				ctx.dataDir,
				workId,
				directory,
			)
			await ctx.evictWorkSessions(workId)
			ctx.publishLibraryChanged(workId)
			return relocated
		})

		registry.register('library.open', async ({ directory }) => {
			const opened = await openLibraryProjects(ctx.dataDir, directory)
			for (const workId of opened.added) ctx.publishLibraryChanged(workId)
			return { added: opened.added.length, found: opened.found }
		})

		registry.register('library.remove', async ({ workId, deleteProject }) => {
			if (deleteProject) {
				const removedWorkIds = await deleteLibraryProject(
					ctx.dataDir,
					workId,
					deleteProject,
					ctx.evictWorkSessions,
					ctx.publishLibraryChanged,
				)
				return { removed: true as const, removedWorkIds }
			}
			await removeLibraryBinding(ctx.dataDir, workId, ctx.evictWorkSessions)
			ctx.publishLibraryChanged(workId)
			return { removed: true as const, removedWorkIds: [workId] }
		})
	},
}
