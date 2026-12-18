import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import type { CommandInput } from '../../contract'
import { DomainProject, workVisualIdea } from '../../domain'
import { Project } from '../../project'
import { createStyleLibraryStore, selectWorkStyle } from '../../style-library'
import type { CapabilityHandlerModule, HostHandlerContext } from './types'

const loadImport = () => import('../../import')

export const importHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'import',
	register(registry, ctx) {
		async function importSource(
			payload: CommandInput<'import.file'>,
			signal: AbortSignal,
		) {
			const { importFileProject, recoverFileImport, readParse } =
				await loadImport()
			const staged: string[] = []
			async function register(workIds: string[], projectDir: string) {
				using project = await DomainProject.open(projectDir)
				const styleStore = createStyleLibraryStore(join(ctx.dataDir, 'styles'))
				const series = await project.read(projectFiles.series)
				for (const workId of workIds) {
					const work = project.store.getWork(workId)
					const styleId = workVisualIdea(project, workId)?.styleId
					if (work && typeof styleId === 'string' && styleId) {
						await selectWorkStyle(project, styleStore, work, styleId, {
							signal,
							preserveExisting: true,
						})
					}
					staged.push(workId)
					let title: string | undefined
					for (const id of series.volumeIds) {
						const volume = await project.read(projectFiles.volume(id))
						if (!volume.workIds.includes(workId)) continue
						title = (await project.read(projectFiles.work(id, workId))).title
						break
					}
					await ctx.rememberBinding(workId, projectDir, title || work?.title)
					// 绑定落盘即书库成员变化：共享书库 store 依赖 library.changed
					// 防抖重读，新导入的作品即时出现在书库。
					ctx.publishLibraryChanged(workId)
				}
			}
			// IMP-3：导入的四个真实阶段以 import.progress 事件发给渲染端；
			// scopeId 用目标目录——新建工程时尚无目录可言，退回源文件路径，
			// 与界面上正在等待的那一次调用一一对应。
			const progressKey = payload.join?.projectDir ?? payload.folder
			const progress = (stage: 'read' | 'parse' | 'build' | 'copy') => {
				ctx.publish({
					scope: 'app',
					scopeId: progressKey,
					seq: 0,
					at: new Date().toISOString(),
					event: {
						type: 'import.progress',
						payload: { projectDir: progressKey, stage },
					},
				})
			}
			try {
				signal.throwIfAborted()
				const recovered = await recoverFileImport(payload, register)
				if (recovered) return recovered
				const config = await ctx.config.get()
				if ('configError' in config)
					throw { code: 'invalid_config', message: '请先恢复损坏的配置。' }
				const parsedSources = payload.parseRef
					? await readParse(ctx.dataDir, payload.parseRef, signal)
					: undefined
				const sourcePath = parsedSources?.[0].sourcePath ?? payload.sourcePath
				if (!sourcePath)
					throw {
						code: 'invalid_input',
						message: '请选择原文或已识别的解析记录。',
					}
				return await importFileProject(
					{
						...payload,
						sourcePath,
						parsedSources,
						defaults: config.creationDefaults,
						presets: config.workflowPresets,
						signal,
						progress,
					},
					register,
				)
			} catch (error) {
				const settled = await Promise.allSettled(
					staged.map(async (id) => {
						await rm(join(ctx.dataDir, 'projects', id), { force: true })
						// CON-2：回滚撤掉的绑定同样释放会话（导入窗口期打开过该作品的边角）。
						await ctx.releaseWorkSessions(id)
					}),
				)
				// The import error propagates either way; a rollback failure on top of
				// it escalates into an AggregateError so neither failure is lost
				// (same shape as the save-data migration rollback).
				const rollbackErrors = settled.flatMap((result, index) =>
					result.status === 'rejected'
						? [
								new Error(
									`Import rollback failed for staged project ${staged[index]}`,
									{ cause: result.reason },
								),
							]
						: [],
				)
				if (rollbackErrors.length)
					throw new AggregateError(
						[error, ...rollbackErrors],
						'Import rollback failed',
					)
				if (
					signal.aborted &&
					(error === signal.reason ||
						(error instanceof Error && error.name === 'AbortError'))
				)
					throw { code: 'cancelled', message: '已取消' }
				throw error
			}
		}

		registry.register('import.inspect', async (input, signal) =>
			(await loadImport()).inspectSources(ctx.dataDir, input, signal),
		)
		registry.register('import.discardParse', async ({ parseRef }) =>
			(await loadImport()).discardParse(ctx.dataDir, parseRef),
		)
		registry.register('import.file', (payload, signal) =>
			importSource(payload, signal),
		)
		registry.register('import.target', async ({ projectDir }) => {
			const { readImportTarget } = await loadImport()
			return readImportTarget(projectDir)
		})
		// IMP-1：恢复核对向导——从工程目录重建 wizard 视图。
		registry.register('import.resume', async ({ projectDir }) => {
			const { resumeImportWizard } = await loadImport()
			return resumeImportWizard(projectDir)
		})
		registry.register(
			'import.readParagraphs',
			async ({ projectDir, ranges }) => {
				const { readImportParagraphs } = await loadImport()
				return readImportParagraphs(projectDir, ranges)
			},
		)
		registry.register('import.discard', async ({ projectDir }) => {
			const { discardImportDraft } = await loadImport()
			return discardImportDraft(projectDir, async (dropped) => {
				for (const workId of dropped) {
					await ctx.evictWorkSessions(workId)
					await ctx.forgetBinding(workId)
					ctx.publishLibraryChanged(workId)
				}
			})
		})
		// IMP-7：加入系列前的只读结构预览。
		registry.register('import.previewJoin', async (payload, signal) => {
			const { previewJoinStructure } = await loadImport()
			return previewJoinStructure({ ...payload, signal })
		})
		registry.register(
			'import.revise',
			async (
				{ projectDir, layout, selectedIllustrations, visualIdea },
				signal,
			) => {
				const { reviseTxtProject } = await loadImport()
				const released: string[] = []
				const result = await reviseTxtProject(
					projectDir,
					layout,
					selectedIllustrations,
					async (dropped) => {
						// CON-2：卷合并丢弃的作品在文件交换之前就完成释放——制作
						// 调度、在途播放器加载与聊天／编辑器会话全部关掉、在途
						// 加载 settle，重写窗口里再没有读者握着卷文件。绑定此时
						// 还不能删：revise 失败/取消会把文件原样搬回，rolled-back
						// 工程里这些作品还在，删掉绑定就把它们从书库弄丢了；
						// 遗忘推迟到 revise 成功之后（下面）。
						released.push(...dropped)
						for (const workId of dropped) await ctx.evictWorkSessions(workId)
					},
					signal,
					visualIdea,
				)
				if (result.status === 'error') return result
				// revise 成功落地：被丢弃的作品连文件一起消失了，现在遗忘绑定。
				for (const workId of released) {
					await ctx.forgetBinding(workId)
					ctx.publishLibraryChanged(workId)
				}
				using merged = await Project.open(result.projectDir)
				const mergedSeries = await merged.read(projectFiles.series)
				for (const workId of result.workIds) {
					let title: string | undefined
					for (const volumeId of mergedSeries.volumeIds) {
						const volume = await merged.read(projectFiles.volume(volumeId))
						if (!volume.workIds.includes(workId)) continue
						title = (await merged.read(projectFiles.work(volumeId, workId)))
							.title
						break
					}
					await ctx.rememberBinding(workId, result.projectDir, title)
					ctx.publishLibraryChanged(workId)
				}
				return result
			},
		)
	},
}
