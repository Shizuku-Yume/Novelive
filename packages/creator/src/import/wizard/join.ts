import { defaultWorkSettings, projectFiles } from '@novelive/format/model'
import { ImportFailureError } from '../../app/import-errors'
import type { ImportErrorCode } from '../../contract/errors'
import type { ExtractedBook, ImportJoined } from '../../contract/import'
import { isFsError } from '../../fs-error'
import {
	type ExtractedIllustrationAsset,
	extractBookIllustrations,
} from '../../infra/import'
import { joinSeriesVolumes, Project, ProjectError } from '../../project'
import {
	creationPlan,
	seedPreferences,
	stageImportIdea,
} from '../bootstrap/creation'
import { volumeTitleOr } from '../bootstrap/sources'
import type {
	ImportProjectOptions,
	ImportWizardView,
	ParsedSource,
} from '../bootstrap/types'
import { decodeTxt, parseTxt, TxtEncodingError } from '../txt'

const invalid = (code: ImportErrorCode, message: string) =>
	new ImportFailureError(code, message)
export type RegisterImported = (
	workIds: string[],
	projectDir: string,
) => Promise<void>

async function openTarget(projectDir: string, seriesId?: string) {
	let project: Project
	try {
		project = await Project.open(projectDir)
	} catch (error) {
		// A folder that is missing or does not hold a readable Novelive
		// project document is exactly the invalid-join-target case; database
		// or filesystem defects beyond that are real errors and propagate.
		if (
			isFsError(error, 'ENOENT', 'ENOTDIR', 'EACCES') ||
			error instanceof ProjectError
		)
			throw invalid('invalid_join_target', '请选择有效的 Novelive 工程文件夹')
		throw error
	}
	try {
		const series = await project.read(projectFiles.series)
		if (seriesId !== undefined && series.seriesId !== seriesId)
			throw invalid('join_series_missing', '所选系列不存在，请重新选择工程')
		for (const volumeId of series.volumeIds) {
			const volume = await project.read(projectFiles.volume(volumeId))
			for (const workId of volume.workIds)
				await project.read(projectFiles.work(volumeId, workId))
		}
		return project
	} catch (error) {
		project.close()
		if (error instanceof ImportFailureError) throw error
		// Only unreadable or invalid project documents mean the series data
		// is invalid; unexpected defects propagate.
		if (isFsError(error, 'ENOENT', 'ENOTDIR') || error instanceof ProjectError)
			throw invalid(
				'join_series_invalid',
				'工程的系列数据无效，请选择有效的 Novelive 工程',
			)
		throw error
	}
}

export async function readImportTarget(projectDir: string) {
	using project = await openTarget(projectDir)
	const series = await project.read(projectFiles.series)
	return {
		projectDir: project.root,
		seriesId: series.seriesId,
		title: series.title,
	}
}

export async function joinImportedVolumes(
	options: ImportProjectOptions,
	bytes: Uint8Array,
	format: ImportWizardView['format'],
	book?: ExtractedBook,
	register?: RegisterImported,
	sources?: readonly ParsedSource[],
): Promise<ImportJoined> {
	if (!options.join) throw invalid('join_target_missing', '请选择要加入的系列')
	using project = await openTarget(
		options.join.projectDir,
		options.join.seriesId,
	)
	if (!bytes.length) throw invalid('join_no_text', '原文无正文，无法加入系列')
	const series = await project.read(projectFiles.series)
	const firstVolume = series.volumeIds[0]
		? await project.read(projectFiles.volume(series.volumeIds[0]))
		: undefined
	const firstWork = firstVolume?.workIds[0]
		? await project.read(
				projectFiles.work(firstVolume.volumeId, firstVolume.workIds[0]),
			)
		: undefined
	let decoded: ReturnType<typeof decodeTxt> | undefined
	if (format === 'txt' && !book) {
		try {
			decoded = decodeTxt(bytes, options.encoding)
		} catch (error) {
			if (error instanceof TxtEncodingError)
				throw invalid(error.code, error.message)
			throw error
		}
	}
	const volumes =
		book?.volumes ??
		parseTxt(decoded?.text ?? '').volumes.map((volume) => ({
			title: volume.title,
			chapters: volume.chapters.map((chapter) => ({
				title: chapter.title,
				paragraphs: chapter.paragraphs.map((paragraph) => paragraph.text),
				notes: chapter.notes,
			})),
		}))
	if (
		!volumes.length ||
		volumes.some(
			(volume) =>
				!volume.chapters.length ||
				volume.chapters.some((chapter) => !chapter.paragraphs.length),
		)
	)
		throw invalid('join_empty_sections', '原文含无正文的卷或章节，无法加入系列')
	const creation = creationPlan(options)
	const language =
		creation.language ??
		firstWork?.language ??
		book?.metadata.language ??
		(decoded
			? decoded.encoding === 'shift_jis'
				? 'ja'
				: decoded.encoding === 'big5'
					? 'zh-TW'
					: 'zh-CN'
			: 'zh-CN')
	// 取消贯穿加入写入（IMP-3/IPC-11）：joinSeriesVolumes 内部在每个
	// 卷/章写边界检查信号，命中即整体回滚——新卷、series.json 与绑定
	// 都不会留下半个结果。
	const originals: {
		format: ImportWizardView['format']
		bytes: Uint8Array
		images: ExtractedIllustrationAsset[]
	}[] = []
	for (const source of sources ?? []) {
		const extracted = source.book
			? await extractBookIllustrations(source.bytes, source.book, {
					previewRemaining: 0,
				})
			: undefined
		if (extracted?.findings.length)
			throw invalid(
				'illustration_mismatch',
				extracted.findings.map((x) => x.note).join('；'),
			)
		for (const [v] of source.structure.volumes.entries()) {
			originals.push({
				format: source.format,
				bytes: source.bytes,
				images:
					extracted?.illustrations.filter((img) => img.volume === v) ?? [],
			})
		}
	}
	const idea = await stageImportIdea(project.root, options.visualIdea)
	const links = await joinSeriesVolumes(
		project,
		volumes.map((volume, index) => {
			const original = originals[index] ?? { format, bytes, images: [] }
			return {
				...volume,
				title: volumeTitleOr(volume, volumes.length, options.title.trim()),
				language,
				settings:
					options.creation || options.defaults
						? creation.settings
						: firstWork
							? firstWork.settings
							: defaultWorkSettings(),
				original: {
					extension:
						original.format === 'markdown' ? ('md' as const) : original.format,
					bytes: original.bytes,
				},
				images: original.images,
			}
		}),
		creation.steps,
		async (workIds) => {
			for (const id of workIds)
				seedPreferences(
					project.database,
					id,
					options,
					creation.steps,
					idea?.visualIdea,
				)
			await register?.(workIds, project.root)
		},
		options.signal,
		{
			onCopy: () => options.progress?.('copy'),
			readingOrder: options.readingOrder,
			preset: creation.workflowPreset,
			...(options.seriesId && options.seriesId !== options.join.seriesId
				? { importId: options.seriesId }
				: {}),
			uploads: idea?.uploads,
		},
	)
	const joined = links.map(({ volumeId, workId }, index) => ({
		volumeId,
		workId,
		title: volumes[index].title,
		chapters: volumes[index].chapters.length,
	}))
	return {
		status: 'joined' as const,
		format,
		projectDir: project.root,
		seriesId: series.seriesId,
		workId: joined[0].workId,
		workIds: joined.map((volume) => volume.workId),
		volumes: joined,
	}
}
