import type { AgentToolResult } from '@earendil-works/pi-agent-core'
import { type Chapter, projectFiles, type Work } from '@novelive/format/model'
import {
	sanitizeCardText,
	type UiCard,
	type UiCardField,
} from '../../../agent-runtime'
import { adaptationChapters } from '../../../domain/outline'
import {
	type ChapterRecord,
	type DomainProject,
	DomainProjectError,
	isFsError,
} from '../../../domain/project'
import type { SourceParagraphItem } from './types'

/** 只在明确指定截止章时启用；不设上限时仍可全文查阅未参与改编的原作。 */
export function boundedChapters(
	{ project, workId }: { project: DomainProject; workId: string },
	throughChapterId: string,
	chapterIds?: readonly string[],
) {
	const chapters = adaptationChapters(project, workId)
	const last = chapters.findIndex((c) => c.chapterId === throughChapterId)
	if (last < 0)
		throw new Error(
			'throughChapterId 不存在或不参与改编，请用 source_read 核对截止章。',
		)
	chapters.length = last + 1
	chapters.reverse()
	if (!chapterIds) return chapters
	const requested = new Set(chapterIds)
	for (const id of requested)
		if (!project.store.getChapter(workId, id))
			throw new Error(
				`chapterIds 中的「${id}」不存在，请用 source_read 核对章节编号。`,
			)
	const scope = chapters.filter((c) => requested.has(c.chapterId))
	if (!scope.length)
		throw new Error(
			'chapterIds 在截止范围内没有参与改编的章节，请修改或省略 chapterIds。',
		)
	return scope
}

export function clampInt(
	value: number | undefined,
	fallback: number,
	max: number,
): number {
	if (value === undefined || !Number.isFinite(value)) return fallback
	return Math.min(Math.max(1, Math.floor(value)), max)
}

export function normalizeOffset(value: number | undefined): number {
	if (value === undefined || !Number.isFinite(value)) return 0
	return Math.max(0, Math.floor(value))
}

export function makeParagraphId(index: number): string {
	return `p${String(index + 1).padStart(4, '0')}`
}

export function splitChapterBody(body: string): string[] {
	const normalized = body.replace(/\r\n/g, '\n')
	if (normalized.trim() === '') return []
	return normalized.replace(/\n$/, '').split('\n\n')
}

export function joinChapterParagraphs(
	paragraphs: readonly SourceParagraphItem[],
): string {
	if (paragraphs.length === 0) return ''
	return `${paragraphs.map((item) => item.text).join('\n\n')}\n`
}
export function translateSourceError(error: unknown, fallback: string): string {
	if (
		(error instanceof DOMException || error instanceof Error) &&
		error.name === 'AbortError'
	) {
		return '本次操作已取消，请重新发起任务。'
	}
	if (isFsError(error, 'ENOENT')) {
		return '未找到对应的原文或配置文件，请确认章节编号与工程目录是否正确。'
	}
	if (isFsError(error, 'EACCES') || isFsError(error, 'EPERM')) {
		return '当前没有读写原文文件的权限，请检查工程目录权限。'
	}
	if (error instanceof DomainProjectError) {
		switch (error.code) {
			case 'conflict':
				return error.message
			case 'not_found':
				return '找不到指定的作品或章节记录，请核对编号后重试。'
			case 'invalid_document':
				return '工程文档格式不符合规范，无法完成读取或保存。'
			case 'path_escape':
				return '目标路径超出工程根目录，操作已被安全拦截。'
			default:
				return fallback
		}
	}
	if (error instanceof Error) {
		const msg = error.message.trim()
		if (
			msg.length > 0 &&
			!/\b(?:ENOENT|EACCES|EPERM|EISDIR|E_[A-Z0-9_]+)\b/.test(msg) &&
			!/^\s+at\s+\S+/m.test(msg) &&
			!msg.startsWith('{')
		) {
			return msg
		}
	}
	return fallback
}

export function errorResult<TDetails>(
	message: string,
	details: TDetails,
): AgentToolResult<TDetails> {
	return {
		isError: true,
		content: [{ type: 'text', text: message }],
		details,
	}
}

export function errorCard(
	title: string,
	summary: string,
	fields?: UiCardField[],
): UiCard {
	return {
		kind: 'tool_result',
		status: 'error',
		title: sanitizeCardText(title),
		summary: sanitizeCardText(summary),
		...(fields && fields.length > 0
			? {
					fields: fields.map((f) => ({
						label: sanitizeCardText(f.label),
						value: sanitizeCardText(f.value),
					})),
				}
			: {}),
	}
}

export async function readOptionalText(
	project: DomainProject,
	relativePath: string,
): Promise<string | undefined> {
	try {
		const raw = await project.readFile(relativePath)
		return raw.toString('utf8')
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return undefined
		throw error
	}
}

export async function readChapterNotesLines(
	project: DomainProject,
	chapterId: string,
): Promise<string[]> {
	const raw = await readOptionalText(
		project,
		projectFiles.chapterNotes(chapterId),
	)
	if (!raw) return []
	return raw
		.replace(/\r\n/g, '\n')
		.split('\n')
		.filter((line) => line.trim().length > 0)
}

export async function resolveWorkTargetLanguage(
	project: DomainProject,
	volumeId: string,
	workId: string,
): Promise<string | undefined> {
	const workDoc = await project.readOptional(
		projectFiles.work(volumeId, workId),
	)
	if (workDoc?.language) return workDoc.language
	const workRecord = project.store.getWork(workId)
	const meta = workRecord?.metadata
	if (meta && typeof meta.targetLanguage === 'string' && meta.targetLanguage) {
		return meta.targetLanguage
	}
	if (meta && typeof meta.language === 'string' && meta.language) {
		return meta.language
	}
	return undefined
}

export async function loadChapterParagraphsFromDisk(
	project: DomainProject,
	volumeId: string,
	workId: string,
	chapterId: string,
): Promise<{
	paragraphs: SourceParagraphItem[]
	chapterDoc: Chapter | undefined
	bodyText: string
}> {
	const bodyText = await readOptionalText(
		project,
		projectFiles.chapterText(chapterId),
	)
	if (bodyText === undefined) {
		throw new DomainProjectError(
			'not_found',
			`找不到章节「${chapterId}」的原文文件`,
			chapterId,
		)
	}
	const chapterDoc = await project.readOptional(
		projectFiles.chapter({ volumeId, workId, chapterId }),
	)
	const texts = splitChapterBody(bodyText)
	const hasMatchingIds =
		chapterDoc !== undefined && chapterDoc.paragraphIds.length === texts.length
	const paragraphs = texts.map((text, index) => ({
		id: hasMatchingIds
			? (chapterDoc.paragraphIds[index] ?? makeParagraphId(index))
			: makeParagraphId(index),
		text,
	}))
	return { paragraphs, chapterDoc, bodyText }
}
export async function updateWorkChapterIdsIfPresent(
	project: DomainProject,
	volumeId: string,
	workId: string,
	updater: (current: readonly string[], work: Work) => string[],
	signal?: AbortSignal,
	fileWriter: Pick<DomainProject, 'write'> = project,
): Promise<Work | undefined> {
	const workDoc = await project.readOptional(
		projectFiles.work(volumeId, workId),
	)
	if (!workDoc) return undefined
	const nextIds = updater(workDoc.chapterIds, workDoc)
	signal?.throwIfAborted()
	await fileWriter.write(
		projectFiles.work(volumeId, workId),
		{
			...workDoc,
			chapterIds: nextIds,
		},
		signal,
	)
	return workDoc
}

export function resequenceChapters(
	project: DomainProject,
	workId: string,
	orderedChapters: readonly ChapterRecord[],
	signal?: AbortSignal,
): void {
	signal?.throwIfAborted()
	orderedChapters.forEach((chapter, index) => {
		project.store.upsertChapter({
			workId,
			chapterId: chapter.chapterId,
			volumeId: chapter.volumeId,
			title: chapter.title,
			seq: index + 1,
			status: chapter.status,
			published: chapter.published,
			revision: chapter.revision,
		})
	})
}
