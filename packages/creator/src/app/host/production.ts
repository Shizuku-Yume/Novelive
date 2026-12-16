import { extname, join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { contentCopy } from '../../cache-copy'
import { playerUnboundMessage } from '../../contract/errors'
import { loadPlayerChapter, loadPlayerStatus, Project } from '../../project'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

export const productionHostModule: CapabilityHandlerModule<HostHandlerContext> =
	{
		capability: 'production',
		register(registry, ctx) {
			registry.register(
				'production.playerChapter',
				async ({ directory, workId, chapterId }, signal) =>
					ctx.playerLoads.track(workId, async () => {
						const linked = await ctx.readBindingDir(workId)
						const targetDir = linked ?? directory
						if (!targetDir)
							throw { code: 'not_found', message: playerUnboundMessage }
						return {
							...(await loadPlayerChapter(
								targetDir,
								workId,
								ctx.cacheDir,
								chapterId,
								signal,
							)),
							linked: Boolean(linked),
						}
					}),
			)

			registry.register(
				'production.playerStatus',
				async ({ directory, workId }) =>
					ctx.playerLoads.track(workId, async () => {
						const linked = await ctx.readBindingDir(workId)
						const targetDir = linked ?? directory
						if (!targetDir)
							throw { code: 'not_found', message: playerUnboundMessage }
						return loadPlayerStatus(targetDir, workId)
					}),
			)

			registry.register(
				'production.resolveAsset',
				async ({ workId, assetId }) => {
					const targetDir = await ctx.readBindingDir(workId)
					if (!targetDir)
						throw { code: 'not_found', message: '工程中找不到这部作品' }
					using project = await Project.open(targetDir)
					const series = await project.read(projectFiles.series)
					let volumeId: string | undefined
					for (const id of series.volumeIds) {
						const volume = await project.read(projectFiles.volume(id))
						if (volume.workIds.includes(workId)) {
							volumeId = id
							break
						}
					}
					if (!volumeId)
						throw { code: 'not_found', message: '工程中找不到这部作品' }
					const registryDoc = await ctx.resolveProjectRegistry(project, {
						level: 'work',
						volumeId,
						workId,
					})
					const entry = registryDoc.entries.find(
						(item) =>
							item.id === assetId &&
							(item.status === 'drawn' || item.status === 'placeholder'),
					)
					if (!entry) return null
					const cachePath = await contentCopy(
						ctx.assetResolveMemo,
						ctx.cacheDir,
						join(project.root, entry.path),
						entry.path,
						extname(entry.path),
						() => project.readFile(entry.path),
					)
					return cachePath ? { cachePath } : null
				},
			)
		},
	}
