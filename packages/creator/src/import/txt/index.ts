import { randomUUID } from 'node:crypto'
import {
	defaultWorkSettings,
	formatVersion,
	type ImportReport,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import { ImportFailureError } from '../../app/import-errors'
import { createPresetWorkflowSteps } from '../../crew'
import { indexImportedSource } from '../../domain/source'
import {
	decodeTxt,
	type HeadingRule,
	parseTxt,
	type TxtEncoding,
	type TxtStructure,
	type TxtVolume,
} from '../../infra/import'
import { type Project, seedImportedWorkInDomainDb } from '../../project'

export {
	decodeTxt,
	detectTxtEncoding,
	encodings,
	type HeadingRule,
	headingRules,
	isDecodeError,
	MAX_CHAPTER_CHARS,
	parseTxt,
	type TxtEncoding,
	TxtEncodingError,
	type TxtStructure,
	type TxtVolume,
} from '../../infra/import'

export interface TxtImportOptions {
	title: string
	language?: string
	encoding?: TxtEncoding
	rules?: HeadingRule[]
	cleanupRules?: RegExp[]
	/** 取消信号：writeTxtLayout 在每个卷/章写边界检查（IMP-3）。 */
	signal?: AbortSignal
}

export async function importTxt(
	project: Project,
	bytes: Uint8Array,
	options: TxtImportOptions,
) {
	const series = await project.read(projectFiles.series)
	if (series.volumeIds.length)
		throw new ImportFailureError(
			'project_not_empty',
			'TXT import requires an empty project',
		)
	const decoded = decodeTxt(bytes, options.encoding)
	const structure = parseTxt(decoded.text, options)
	const language =
		options.language ??
		(decoded.encoding === 'shift_jis'
			? 'ja'
			: decoded.encoding === 'big5'
				? 'zh-TW'
				: 'zh-CN')
	const report: ImportReport & {
		encoding: TxtEncoding
		structure: TxtStructure
	} = {
		formatVersion,
		check: {
			title: options.title,
			language,
			chapterFindings: structure.findings.map((finding) => {
				const chapters = structure.volumes.flatMap((volume) => volume.chapters)
				const chapter =
					chapters.findLast((chapter) => chapter.line <= finding.line) ??
					chapters[0]
				return {
					chapterId: chapter.chapterId,
					note: `${finding.code}: ${finding.note} (line ${finding.line}: ${finding.title})`,
				}
			}),
		},
		volumeSuggestions: structure.volumes
			.filter((volume) => volume.chapters.length)
			.map((volume) => ({
				title: volume.title,
				firstChapterId: volume.chapters[0].chapterId,
				lastChapterId: volume.chapters[volume.chapters.length - 1].chapterId,
			})),
		encoding: decoded.encoding,
		structure,
	}
	await project.writeFile(projectFiles.original('txt'), bytes)
	const writtenWorks = await writeTxtLayout(project, structure.volumes, {
		title: options.title,
		language,
		signal: options.signal,
	})
	indexImportedSource(project.database, writtenWorks)
	for (const item of writtenWorks) {
		seedImportedWorkInDomainDb(project.database, {
			workId: item.workId,
			volumeId: item.volumeId,
			title: options.title,
			chapters: item.chapters,
			sourceFormat: 'txt',
			volumeCount: writtenWorks.length,
			workflowSteps: createPresetWorkflowSteps('default'),
		})
	}
	await project.write(projectFiles.importReport, report)
	await project.write(projectFiles.series, {
		...series,
		volumeIds: structure.volumes.map((volume) => volume.volumeId),
	})
	return report
}

export interface WrittenVolumeLayout {
	volumeId: string
	workId: string
	chapters: TxtVolume['chapters']
}

export async function writeTxtLayout(
	project: Project,
	volumes: TxtVolume[],
	options: {
		title: string
		language: string
		workIds?: string[]
		settings?: WorkSettings
		/** 取消信号：命中即抛 `{code:'cancelled'}`，调用方负责回滚（IMP-3）。 */
		signal?: AbortSignal
	},
): Promise<WrittenVolumeLayout[]> {
	// 每个卷/章写边界都检查取消：中断时正在写的卷是半成品，由 revise 的
	// 搬开-恢复路径或 import 的整体回滚负责清理，这里只管尽快停笔。
	const checkAborted = () => {
		if (options.signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	}
	const result: Array<{
		volumeId: string
		workId: string
		chapters: TxtVolume['chapters']
	}> = []
	for (const [index, volume] of volumes.entries()) {
		checkAborted()
		const workId = options.workIds?.[index] ?? randomUUID()
		await project.write(projectFiles.volume(volume.volumeId), {
			formatVersion,
			volumeId: volume.volumeId,
			title: volume.title,
			workIds: [workId],
		})
		await project.write(projectFiles.work(volume.volumeId, workId), {
			formatVersion,
			workId,
			title: options.title,
			chapterIds: volume.chapters.map((chapter) => chapter.chapterId),
			version: 0,
			minReaderVersion: 1,
			appVersion: '0.1.0',
			language: options.language,
			settings: options.settings ?? defaultWorkSettings(),
		})
		for (const chapter of volume.chapters) {
			checkAborted()
			await project.write(
				projectFiles.chapter({
					volumeId: volume.volumeId,
					workId,
					chapterId: chapter.chapterId,
				}),
				{
					formatVersion,
					chapterId: chapter.chapterId,
					title: chapter.title,
					paragraphIds: chapter.paragraphs.map((paragraph) => paragraph.id),
					sceneIds: [],
					cg: [],
				},
			)
			await project.writeFile(
				projectFiles.chapterText(chapter.chapterId),
				chapter.paragraphs.map((paragraph) => paragraph.text).join('\n\n') +
					(chapter.paragraphs.length ? '\n' : ''),
			)
			await project.writeFile(
				projectFiles.chapterNotes(chapter.chapterId),
				chapter.notes.join('\n') + (chapter.notes.length ? '\n' : ''),
			)
		}
		result.push({
			volumeId: volume.volumeId,
			workId,
			chapters: volume.chapters,
		})
	}
	return result
}
