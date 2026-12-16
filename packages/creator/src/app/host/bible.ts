import { extname, join } from 'node:path'
import {
	confirmBibleBatch,
	getBible,
	keepStaleAsset,
	openBibleProject,
	readSourceParagraphs,
	referenceSlotOf,
} from '../../bible'
import { contentCopy } from '../../cache-copy'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const bibleHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'bible',
	register(registry, ctx) {
		registry.register('bible.get', async (input) => {
			using project = await openBibleProject(ctx.dataDir, input.workId)
			const result = await getBible(project, input)
			// 参考图显示投影（与编辑器条目的缓存复制同一语义，任务 08）：
			// references[].path 的工程内路径是持久真相，但 novelive://cache 只
			// 服务 userData 缓存目录——出网前逐张复制成内容寻址的缓存副本，
			// 界面 resourceUrl() 直用。文件缺失（作品包不含原图等）保留原路径
			// 透出。Agent
			// 提议的条目负载由创作端从自己的设定集读取构造，永不回吃 wire
			// 上的投影路径。
			const projectReferences = async <
				T extends { references?: { path: string; description: string }[] },
			>(
				entries: T[],
			): Promise<T[]> =>
				Promise.all(
					entries.map(async (entry) => {
						if (!entry.references?.length) return entry
						return {
							...entry,
							references: await Promise.all(
								entry.references.map(async (reference) => {
									// 结构化槽位是 wire 投影层的派生（description 前缀规则
									// 与 visual-workbench/references 的 slotOf 同源）——UI 的
									// 槽位判定不匹配中文前缀；不落库。
									const slot = referenceSlotOf(reference.description)
									const withSlot = slot ? { ...reference, slot } : reference
									const cachePath = await contentCopy(
										ctx.referenceCopyMemo,
										ctx.cacheDir,
										join(project.root, reference.path),
										reference.path,
										extname(reference.path),
										() => project.readFile(reference.path),
									)
									if (cachePath === undefined) return withSlot
									return { ...withSlot, path: cachePath }
								}),
							),
						}
					}),
				)
			return {
				...result,
				characters: await projectReferences(result.characters),
				locations: await projectReferences(result.locations),
				styles: await projectReferences(result.styles),
			}
		})

		registry.register('bible.sourceParagraphs', async (input) => {
			using project = await openBibleProject(ctx.dataDir, input.workId)
			return await readSourceParagraphs(project, input)
		})

		registry.register('bible.confirmBatch', async (input) => {
			using project = await openBibleProject(ctx.dataDir, input.workId)
			const result = await confirmBibleBatch(project, input)
			// 零确认即零写入（全部跳过或没有命中）：不写盘就不发事件，
			// 避免打开中的设定集页为一次无变化的批量确认重读一遍。
			if (result.confirmedCount > 0)
				ctx.publishBibleChanged({
					workId: input.workId,
					volumeId: input.volumeId,
					reason: 'confirm',
				})
			return result
		})

		registry.register('production.keepStaleAsset', async (input) => {
			using project = await openBibleProject(ctx.dataDir, input.workId)
			const result = await keepStaleAsset(project, input)
			ctx.publishBibleChanged({
				workId: input.workId,
				reason: 'keep',
			})
			return result
		})
	},
}
