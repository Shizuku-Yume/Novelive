import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
	type WorkSettings,
} from '@novelive/format/model'
import type { WorkflowStep } from '../../domain/project'
import { indexImportedSource, SourceIndex } from '../../domain/source'
import type { ExtractedIllustrationAsset } from '../../infra/import'
import type { Project } from '../document'
import { seedImportedWorkInDomainDb } from './crew-seed'

export type JoinBook = {
	title: string
	language: string
	chapters: readonly {
		title: string
		paragraphs: readonly string[]
		notes?: readonly string[]
	}[]
	original?: {
		extension: 'txt' | 'epub' | 'md' | 'docx' | 'pdf'
		bytes: Uint8Array
	}
	images?: readonly ExtractedIllustrationAsset[]
	settings?: WorkSettings
}

interface JoinOptions {
	importId?: string
	onCopy?: () => void
	readingOrder?: number
	preset?: string
	uploads?: { target: string; bytes: Buffer }[]
}
const pendingJoins = new Map<string, Promise<unknown>>()

export async function joinSeriesVolumes(
	project: Project,
	books: readonly JoinBook[],
	workflowSteps: readonly WorkflowStep[],
	beforePublish?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	options?: JoinOptions,
) {
	const previous = pendingJoins.get(project.root)
	// Serialize joins per project. The rejection handler only sequences the
	// queue: the prior join's error still propagates to its own caller through
	// the promise it awaits, while the next join must start regardless of how
	// the previous one settled.
	const running = (previous ?? Promise.resolve()).then(
		() =>
			appendVolumes(
				project,
				books,
				workflowSteps,
				beforePublish,
				signal,
				options,
			),
		() =>
			appendVolumes(
				project,
				books,
				workflowSteps,
				beforePublish,
				signal,
				options,
			),
	)
	pendingJoins.set(project.root, running)
	try {
		return await running
	} finally {
		if (pendingJoins.get(project.root) === running)
			pendingJoins.delete(project.root)
	}
}

/** 一次加入的卷规划：新鲜铸造的卷/作品/章节 id 与原文内容配对。 */
export type PlannedVolume = {
	book: JoinBook
	volumeId: string
	workId: string
	chapterIds: string[]
}

function joinId(importId: string, index: number) {
	const hex = createHash('sha256').update(`${importId}:${index}`).digest('hex')
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function planVolume(
	book: JoinBook,
	importId?: string,
	index = 0,
): PlannedVolume {
	if (
		!book.title.trim() ||
		!book.language.trim() ||
		!book.chapters.length ||
		book.chapters.some(
			(chapter) =>
				!chapter.title.trim() ||
				!chapter.paragraphs.length ||
				chapter.paragraphs.some((text) => !text.length),
		)
	)
		throw new Error(
			'Joining a series requires a title, language and nonempty chapters',
		)
	const workId = importId ? joinId(importId, index) : randomUUID()
	const volumeId = `joined-${workId}`
	const chapterIds = book.chapters.map(
		(_, index) => `${volumeId}-ch${index + 1}`,
	)
	return { book, volumeId, workId, chapterIds }
}

async function appendVolumes(
	project: Project,
	books: readonly JoinBook[],
	workflowSteps: readonly WorkflowStep[],
	beforePublish?: (workIds: string[]) => Promise<void>,
	signal?: AbortSignal,
	options?: JoinOptions,
) {
	const volumes = books.map((book, i) => planVolume(book, options?.importId, i))
	// 取消（IMP-3/IPC-11）：信号贯穿整条写入链。每个卷/章写边界都检查一次，
	// 命中取消时走同一个 catch 回滚——已落盘的卷目录、章节文本与原文副本
	// 全部清掉，series.json 从未改写，beforePublish 的绑定要么还没发生、
	// 要么由调用方（runtime 导入回滚）撤掉。取消像这次加入没发生过。
	const checkAborted = () => {
		if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	}
	checkAborted()
	const series = await project.read(projectFiles.series)
	const links = volumes.map(({ volumeId, workId, chapterIds }) => ({
		seriesId: series.seriesId,
		volumeId,
		workId,
		chapterIds,
	}))
	if (
		options?.importId &&
		volumes.every(({ volumeId }) => series.volumeIds.includes(volumeId))
	) {
		return links
	}
	if (
		options?.importId &&
		volumes.some(
			({ volumeId }) =>
				series.volumeIds.includes(volumeId) ||
				existsSync(join(project.root, 'volumes', volumeId)) ||
				existsSync(join(project.root, 'source', 'imports', volumeId)),
		)
	) {
		throw {
			code: 'project_not_empty',
			message: '上次导入只写入了部分工程，原目录已保留。',
		}
	}
	const order = (options?.readingOrder ?? series.volumeIds.length + 1) - 1
	if (!Number.isInteger(order) || order < 0 || order > series.volumeIds.length)
		throw { code: 'validation', message: '目标阅读顺位超出当前系列。' }
	const uploaded: string[] = []
	const staged = []
	try {
		for (const volume of volumes) {
			checkAborted()
			staged.push(volume)
			await writeVolume(
				project,
				volume,
				checkAborted,
				volume === volumes[0] ? options?.onCopy : undefined,
			)
			const { workId, volumeId, chapterIds, book } = volume
			indexImportedSource(
				project.database,
				[
					{
						workId,
						volumeId,
						chapters: book.chapters.map((chapter, i) => ({
							chapterId: chapterIds[i],
							title: chapter.title,
							paragraphs: chapter.paragraphs.map((text, p) => ({
								id: `p${String(p + 1).padStart(4, '0')}`,
								text,
							})),
						})),
					},
				],
				(book.images ?? []).map((image) => ({
					...image,
					volume: 0,
					id: `${volumeId}-${image.id}`,
					cachePath: joinedImagePath(volumeId, image.id),
				})),
			)
			seedImportedWorkInDomainDb(project.database, {
				workId,
				volumeId,
				title: book.title,
				chapters: book.chapters.map((chapter, idx) => ({
					chapterId: chapterIds[idx],
					title: chapter.title,
				})),
				sourceFormat: book.original?.extension,
				volumeCount: 1,
				preset: options?.preset,
				illustrationCount: book.images?.length,
				workflowSteps,
			})
		}
		for (const upload of options?.uploads ?? []) {
			checkAborted()
			await writeExclusive(project, upload.target, upload.bytes)
			uploaded.push(upload.target)
		}
		await beforePublish?.(volumes.map(({ workId }) => workId))
		checkAborted()
		await project.write(projectFiles.series, {
			...series,
			volumeIds: [
				...series.volumeIds.slice(0, order),
				...volumes.map(({ volumeId }) => volumeId),
				...series.volumeIds.slice(order),
			],
		})
	} catch (error) {
		// Cleanup path: the primary error propagates from the rethrow below;
		// this only removes the half-written staged volume files, and each
		// deletion failure is logged rather than silently dropped.
		for (const target of uploaded) await project.removeFile(target)
		const sourceIndex = new SourceIndex(project.database)
		for (const { workId } of staged) {
			project.database.prepare('DELETE FROM work WHERE work_id = ?').run(workId)
			sourceIndex.removeWork(workId)
			project.database
				.prepare('DELETE FROM source_anchor WHERE source_work_id=?')
				.run(workId)
		}
		await Promise.all(
			staged.flatMap(({ volumeId, chapterIds }) =>
				[
					`volumes/${volumeId}`,
					`source/imports/${volumeId}`,
					...chapterIds.flatMap((chapterId) => [
						projectFiles.chapterText(chapterId),
						projectFiles.chapterNotes(chapterId),
					]),
				].map((path) =>
					project.removeFile(path, { recursive: true }).catch((error) => {
						console.error(`join cleanup: failed to remove ${path}`, error)
					}),
				),
			),
		)
		throw error
	}
	return links
}

// Joined chapter ids are freshly minted per join, so a pre-existing file at
// any of these paths means the project already holds colliding content and
// the join must fail rather than overwrite it — the exclusive check runs at
// install time, inside the containment-checked write path, so the staged
// temporary file is discarded instead of replacing existing content.
async function writeExclusive(
	project: Project,
	relative: string,
	value: string | Uint8Array,
) {
	await project.writeFile(relative, value, (rename) => {
		if (existsSync(join(project.root, relative)))
			throw new Error(`Project file already exists: ${relative}`)
		rename()
		return true
	})
}

function joinedImagePath(volumeId: string, id: string) {
	return `source/imports/${volumeId}/illustrations/${id}.png`
}

async function writeVolume(
	project: Project,
	{ book, volumeId, workId, chapterIds }: PlannedVolume,
	checkAborted?: () => void,
	onCopy?: () => void,
) {
	const sourceDir = `source/imports/${volumeId}`
	await mkdir(join(project.root, 'volumes'), { recursive: true })
	await mkdir(join(project.root, 'volumes', volumeId))
	await mkdir(join(project.root, 'source', 'imports'), { recursive: true })
	await mkdir(join(project.root, sourceDir))
	await mkdir(join(project.root, 'source', 'chapters'), { recursive: true })
	for (const [index, chapter] of book.chapters.entries()) {
		// 章写边界：取消命中时本章尚未落盘多少算多少——staged 回滚按
		// 章节清单整体清扫，半截章节文件同样被抹掉。
		checkAborted?.()
		const chapterId = chapterIds[index]
		await writeExclusive(
			project,
			projectFiles.chapterText(chapterId),
			`${chapter.paragraphs.join('\n\n')}\n`,
		)
		await writeExclusive(
			project,
			projectFiles.chapterNotes(chapterId),
			(chapter.notes ?? []).join('\n'),
		)
		await project.write(projectFiles.chapter({ volumeId, workId, chapterId }), {
			formatVersion,
			chapterId,
			title: chapter.title,
			paragraphIds: chapter.paragraphs.map(
				(_, i) => `p${String(i + 1).padStart(4, '0')}`,
			),
			sceneIds: [],
			cg: [],
		})
	}
	checkAborted?.()
	onCopy?.()
	checkAborted?.()
	for (const image of book.images ?? []) {
		checkAborted?.()
		await writeExclusive(
			project,
			joinedImagePath(volumeId, image.id),
			image.image,
		)
	}
	if (book.original)
		await writeExclusive(
			project,
			`${sourceDir}/original.${book.original.extension}`,
			book.original.bytes,
		)
	await project.write(projectFiles.work(volumeId, workId), {
		formatVersion,
		workId,
		title: book.title,
		language: book.language,
		chapterIds,
		version: 0,
		minReaderVersion: 1,
		appVersion: '0.1.0',
		settings: book.settings ?? defaultWorkSettings(),
	})
	await project.write(projectFiles.volume(volumeId), {
		formatVersion,
		volumeId,
		title: book.title,
		workIds: [workId],
	})
}
