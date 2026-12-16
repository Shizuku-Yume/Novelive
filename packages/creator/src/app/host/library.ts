import {
	listLibrary,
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

		registry.register('library.remove', async ({ workId, trash }) => {
			// 先读出绑定目标（回收站要用），再把内存里这部作品的一切会话
			// 关掉——制作（调度器、工程句柄）、Agent 聊天与编辑器——否则
			// 回收站挪走的文件夹还被人握着，打开的编辑器继续对着不存在的
			// 文件报错（CON-2 同类）。
			const bindingTarget = await ctx.readBindingDir(workId)
			if (!bindingTarget)
				throw { code: 'not_found', message: '书库里没有这部作品' }
			await ctx.evictWorkSessions(workId)
			await removeLibraryBinding(ctx.dataDir, workId)
			// 绑定已忘：无论回收站步骤成败，书库成员已经变了。
			ctx.publishLibraryChanged(workId)
			let trashed = false
			let trashError: string | undefined
			if (trash) {
				if (!ctx.trashItems) {
					trashError = '当前环境没有系统回收站'
				} else {
					try {
						await ctx.trashItems([bindingTarget])
						trashed = true
					} catch (error) {
						trashError = error instanceof Error ? error.message : String(error)
					}
				}
			}
			return {
				removed: true as const,
				trashed,
				...(trashError ? { trashError } : {}),
			}
		})
	},
}
