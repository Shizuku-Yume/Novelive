import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { ImportFailureError, importFailure } from '../../app/import-errors'
import { createPresetWorkflowSteps } from '../../crew'
import { contentRefForBytes } from '../../domain/assets'
import {
	musicCatalogueFile,
	readPublishedMusic,
	workMusicPath,
} from '../../domain/music'
import {
	auditedTransaction,
	DomainProjectError,
	withResourceLock,
} from '../../domain/project'
import { existing } from '../../fs-error'
import { Project, seedImportedWorkInDomainDb } from '../../project'
import { type WrittenVolumeLayout, writeTxtLayout } from '../txt'

import {
	applyLayout,
	readImportWizard,
	remapLayout,
	reserveSessionChapters,
} from './layout'
import {
	findingParagraphs,
	firstSettings,
	workIds,
	writeWizardState,
} from './state'
import type { ImportLayout, VisualIdea, WizardReport } from './types'
import {
	reportVisualIdea,
	stageVisualIdeaUploads,
	writeAndPruneVisualIdeaUploads,
} from './visual-idea'

export async function reviseTxtProject(
	projectDir: string,
	layout: ImportLayout,
	selectedIllustrations?: string[],
	release?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	visualIdea?: VisualIdea,
) {
	try {
		return await reviseProject(
			projectDir,
			layout,
			selectedIllustrations,
			release,
			signal,
			visualIdea,
		)
	} catch (error) {
		if (error instanceof ImportFailureError) return importFailure('txt', error)
		throw error
	}
}

async function reviseProject(
	projectDir: string,
	layout: ImportLayout,
	selectedIllustrations?: string[],
	release?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	visualIdea?: VisualIdea,
) {
	// 取消一律转成类型化 cancelled：命令层与界面按 code 识别，不认 DOMException。
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	using project = await Project.open(projectDir)

	const report = (await project.read(projectFiles.importReport)) as WizardReport
	const selected = selectedIllustrations ?? report.selectedIllustrations ?? []
	const illustrations = report.illustrations ?? []
	if (new Set(selected).size !== selected.length)
		throw new ImportFailureError(
			'invalid_illustration_selection',
			'插图选择无效',
		)
	const selectedCandidates = selected.map((id) => {
		const candidate = illustrations.find((candidate) => candidate.id === id)
		if (!candidate)
			throw new ImportFailureError(
				'invalid_illustration_selection',
				'插图选择无效',
			)
		return candidate
	})
	const ideaInput = visualIdea ?? reportVisualIdea(report)
	const { ideaReferences, uploads, storedReferences } =
		await stageVisualIdeaUploads(project.root, ideaInput)
	const volumes = applyLayout(report.structure, layout)
	reserveSessionChapters(project.database, layout, volumes)
	const ids = await workIds(project)
	if (
		ids.length !==
		(report.layout?.volumes.length ?? report.structure.volumes.length)
	)
		throw new ImportFailureError(
			'relayout_volume_added',
			'系列已添加新卷，不能重新划分原文',
		)
	// 取消贯穿核对重写（IMP-3/IPC-11）：每个阶段边界都检查信号。搬开
	// volumes/source/chapters 之前的取消什么都不用恢复；之后的取消走
	// 同一条搬回路径——工程保持重写前的状态，reviewed 不落盘。
	const checkAborted = () => {
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	}
	checkAborted()
	for (const candidate of selectedCandidates) {
		const path = `source/references/${candidate.id}.png`
		await project.writeFile(path, await project.readFile(candidate.cachePath))
		checkAborted()
	}
	await writeAndPruneVisualIdeaUploads(
		project.root,
		ideaReferences,
		uploads,
		storedReferences,
		checkAborted,
	)
	const settings = {
		...(await firstSettings(project)),
		autoFinalize: layout.autoFinalize,
		confirmFirstChapter: layout.confirmFirstChapter,
	}
	const title = layout.title.trim()
	const staged = ['volumes', 'source/chapters'].map((path) => [
		join(project.root, path),
		join(project.root, `${path}.previous`),
	])
	checkAborted()
	// CON-2 顺序：卷合并丢弃的作品必须在 volumes/source/chapters 搬动
	// 之前就完成释放（blocked + invalidated + 在途加载 settle）。
	await release?.(ids.slice(volumes.length))
	await withResourceLock(
		project,
		ids.map((id) => `music:${id}`),
		async () => {
			const oldVolume = project.database.prepare(
				'SELECT volume_id FROM work WHERE work_id=?',
			)
			let swapped = false
			let writtenWorks: WrittenVolumeLayout[]
			try {
				for (const [path, previous] of staged) {
					await rm(previous, { recursive: true, force: true })
					await rename(path, previous)
				}
				swapped = true
				checkAborted()
				writtenWorks = await writeTxtLayout(project, volumes, {
					title,
					language: layout.language,
					workIds: ids,
					settings,
					signal,
				})
				// 核对重写会替换整棵 volumes；沿用作品自己的已选快照，不重新查库。
				for (const { workId, volumeId } of writtenWorks) {
					const previousVolumeId = oldVolume.get(workId)?.volume_id
					if (typeof previousVolumeId !== 'string') continue
					const previous = projectFiles.work(previousVolumeId, workId)
					const catalogue = musicCatalogueFile(previousVolumeId, workId)
					const saved = await existing(() =>
						project.read({
							...catalogue,
							path: catalogue.path.replace(/^volumes\//, 'volumes.previous/'),
						}),
					)
					for (const track of saved?.music ?? []) {
						checkAborted()
						const path = workMusicPath(previousVolumeId, workId, track)
						const bytes = await readPublishedMusic(
							project,
							path.replace(/^volumes\//, 'volumes.previous/'),
							track,
						)
						if (!bytes)
							throw new DomainProjectError(
								'conflict',
								'作品配乐已变化，请重新导入。',
							)
						await project.writeFile(
							workMusicPath(volumeId, workId, track),
							bytes,
						)
					}
					if (saved)
						await project.write(musicCatalogueFile(volumeId, workId), saved)
					const { styleReference } = await project.read({
						...previous,
						path: previous.path.replace(/^volumes\//, 'volumes.previous/'),
					})
					if (!styleReference) continue
					for (const sample of styleReference.samples) {
						checkAborted()
						const { path, contentId } = sample.contentRef
						const bytes = await project.readFile(
							path.replace(/^volumes\//, 'volumes.previous/'),
						)
						if (contentRefForBytes(path, bytes).contentId !== contentId)
							throw new DomainProjectError(
								'conflict',
								'作品画风样本已变化，请重新选择画风。',
							)
						sample.contentRef.path = `volumes/${volumeId}/works/${workId}/assets/style/samples/${contentId}.webp`
						await project.writeFile(sample.contentRef.path, bytes)
					}
					const file = projectFiles.work(volumeId, workId)
					await project.write(file, {
						...(await project.read(file)),
						styleReference,
					})
				}
				checkAborted()
				auditedTransaction(project.database, () => {
					remapLayout(
						project.database,
						report.structure,
						layout,
						ids,
						writtenWorks,
					)
					for (const droppedId of ids.slice(volumes.length)) {
						project.database
							.prepare('DELETE FROM work WHERE work_id = ?')
							.run(droppedId)
					}
					for (const item of writtenWorks) {
						project.database
							.prepare('DELETE FROM chapter WHERE work_id = ?')
							.run(item.workId)
						seedImportedWorkInDomainDb(project.database, {
							workId: item.workId,
							volumeId: item.volumeId,
							title,
							chapters: item.chapters,
							sourceFormat: report.format,
							volumeCount: writtenWorks.length,
							illustrationCount: selected.length,
							workflowSteps: createPresetWorkflowSteps('default'),
						})
						project.database
							.prepare(
								"UPDATE chapter SET participates_in_adaptation=0 WHERE work_id=? AND EXISTS(SELECT 1 FROM work WHERE work_id=? AND json_extract(metadata_json,'$.participatesInAdaptation')=0)",
							)
							.run(item.workId, item.workId)
					}
				})
			} catch (error) {
				// 取消与失败共享同一条搬回路径：只要 volumes/source/chapters 被
				// 搬开过就原样搬回——取消落进这个窗口时，工程内容与核对状态都
				// 跟重写前一致，「取消像什么都没发生」对 revise 同样成立。
				if (swapped) {
					for (const [path, previous] of staged) {
						await rm(path, { recursive: true, force: true })
						await rename(previous, path)
					}
				}
				throw error
			}
		},
	)
	for (const [, previous] of staged)
		await rm(previous, { recursive: true, force: true })
	const chapters = volumes.flatMap((volume) => volume.chapters)
	const starts = layout.chapters.map((chapter) => chapter.start)
	const next: WizardReport = {
		...report,
		// 旧字段迁移到此为止：合并清单与未分类上传不再写回——画风参考
		// 候选由入选插图副本与 visualIdea 参考图按裁切分类现算（session
		// 的 confirmSeriesStyleReferences），上传统一进 visualIdea.references。
		references: undefined,
		externalReferences: undefined,
		visualIdea: {
			...(ideaInput.styleId ? { styleId: ideaInput.styleId } : {}),
			...(ideaInput.extraStyleText?.trim()
				? { extraStyleText: ideaInput.extraStyleText.trim() }
				: {}),
			references: ideaReferences,
		},
		selectedIllustrations: selected,
		check: {
			title,
			language: layout.language,
			chapterFindings: findingParagraphs(report.structure).map((finding) => ({
				chapterId:
					chapters[
						Math.max(
							starts.findLastIndex((start) => start <= finding.paragraph),
							0,
						)
					]?.chapterId ?? chapters[0].chapterId,
				note: finding.record,
			})),
		},
		layout: { ...layout, title },
	}
	await project.write(projectFiles.importReport, next)
	const series = await project.read(projectFiles.series)
	await project.write(projectFiles.series, {
		...series,
		title,
		volumeIds: volumes.map((volume) => volume.volumeId),
	})
	// 核对完成：wizard 状态落盘，书库不再显示「导入尚未核对」。
	await writeWizardState(project.root, { reviewed: true })
	return readImportWizard(project)
}
