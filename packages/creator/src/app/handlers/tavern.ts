import { DomainProjectError } from '../../domain/project'
import {
	exportTavern,
	lineCounts,
	portraitOf,
	readWorld,
} from '../../domain/tavern'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const tavernHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'tavern',
		register(registry, ctx) {
			const open = async (workId: string) => {
				const project = await ctx.openProjectForWork(workId)
				const work = project.store.getWork(workId)
				if (!work)
					throw new DomainProjectError('not_found', '找不到作品', workId)
				return { project, ref: { workId, volumeId: work.volumeId } }
			}
			registry.register('tavern.characters', ({ workId }) =>
				ctx.runWrapped(async () => {
					const { project, ref } = await open(workId)
					const world = await readWorld(project, ref)
					const counts = lineCounts(world)
					const characters = await Promise.all(
						world.bible.character.map(async (c) => {
							const portrait = portraitOf(project, workId, c.id)
							const cachePath =
								portrait &&
								(await ctx.copyProjectImageToCache(project, portrait.filePath))
							return {
								characterId: c.id,
								name: c.name,
								...(c.identity ? { identity: c.identity } : {}),
								major: Boolean(c.major),
								lineCount: counts.get(c.id) ?? 0,
								...(cachePath ? { cachePath } : {}),
							}
						}),
					)
					return {
						characters: characters.sort((a, b) => b.lineCount - a.lineCount),
						entryCount: world.entries.length,
					}
				}),
			)
			registry.register('tavern.export', ({ workId, ...input }, signal) =>
				ctx.runWrapped(async () => {
					const { project, ref } = await open(workId)
					return exportTavern(project, ref, { ...input, signal })
				}),
			)
		},
	}
