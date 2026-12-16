import { projectFiles } from '@novelive/format/model'
import {
	decodeTxt,
	type EpubFinding,
	type EpubNavigationMethod,
	type ExtractedBook,
	type ExtractedBookMetadata,
	type ExtractedIllustrationLocation,
	type ExtractedVolume,
	extractBookIllustrations,
	extractDocx,
	extractEpub,
	extractMarkdown,
	extractPdf,
	type HeadingRule,
	parseTxt,
	type TxtEncoding,
	type TxtFinding,
	type TxtVolume,
} from '../../infra/import/parsers'
import { indexImportedSource } from '../source'
import type { DomainProject } from './project'

export {
	annotation,
	assertSafeZipEntries,
	DocxImportError,
	decodeScreeningImages,
	decodeTxt,
	detectTxtEncoding,
	type EncodingCandidate,
	type EpubBook,
	type EpubExtraction,
	type EpubFinding,
	EpubImportError,
	type EpubImportErrorCode,
	type EpubNavigationMethod,
	type ExtractedBook,
	type ExtractedBookMetadata,
	type ExtractedChapter,
	type ExtractedIllustrationAsset,
	type ExtractedIllustrationLocation,
	type ExtractedVolume,
	encodings,
	extractBookIllustrations,
	extractDocx,
	extractEpub,
	extractMarkdown,
	extractPdf,
	type HeadingRule,
	headingRules,
	ILLUSTRATION_PREVIEW_LIMIT,
	type IllustrationExtractionFinding,
	type ImportExtraction,
	isDecodeError,
	isUnsafeArchivePath,
	MAX_CHAPTER_CHARS,
	type MarkdownBook,
	MarkdownImportError,
	noteLine,
	PdfImportError,
	type PdfImportErrorCode,
	parseTxt,
	type ScreeningImage,
	type TxtChapter,
	type TxtEncoding,
	TxtEncodingError,
	type TxtFinding,
	type TxtStructure,
	type TxtVolume,
	watermark,
} from '../../infra/import/parsers'

export type SourceFormat = 'txt' | 'epub' | 'markdown' | 'md' | 'docx' | 'pdf'
export type OriginalExtension = 'txt' | 'epub' | 'md' | 'docx' | 'pdf'

export interface ExtractBookInput {
	format: SourceFormat
	bytes: Uint8Array
	encoding?: TxtEncoding
	headingRules?: HeadingRule[]
	cleanupRules?: RegExp[]
}

export type ExtractBookResult =
	| {
			book?: ExtractedBook
			status: 'ready'
			format: OriginalExtension
			encoding?: TxtEncoding
			metadata: ExtractedBookMetadata
			volumes: TxtVolume[]
			findings: TxtFinding[]
			epubFindings: EpubFinding[]
			illustrations: ExtractedIllustrationLocation[]
			navigation?: EpubNavigationMethod
	  }
	| {
			status: 'unsupported'
			format: 'pdf'
			reason: 'no_extractable_text'
	  }

export interface ImportSourceInput extends ExtractBookInput {
	workForVolume?: (volumeId: string, index: number) => string
	workId?: string
	title?: string
}

export interface ImportedChapterSummary {
	volumeId: string
	chapterId: string
	title: string
	seq: number
	textPath: string
	notesPath: string
	paragraphCount: number
	noteCount: number
}

export type ImportSourceResult =
	| {
			status: 'ready'
			format: OriginalExtension
			originalPath: string
			encoding?: TxtEncoding
			metadata: ExtractedBookMetadata
			volumes: TxtVolume[]
			chapters: ImportedChapterSummary[]
			findings: TxtFinding[]
			epubFindings: EpubFinding[]
			illustrations: ExtractedIllustrationLocation[]
			navigation?: EpubNavigationMethod
	  }
	| {
			status: 'unsupported'
			format: 'pdf'
			reason: 'no_extractable_text'
	  }

function toTxtVolumes(volumes: readonly ExtractedVolume[]): TxtVolume[] {
	let chapterCounter = 0
	return volumes.map((volume, volumeIndex) => ({
		volumeId: `v${String(volumeIndex + 1).padStart(4, '0')}`,
		title: volume.title,
		chapters: volume.chapters.map((chapter) => ({
			chapterId: `ch${String(++chapterCounter).padStart(4, '0')}`,
			title: chapter.title,
			line: chapterCounter,
			paragraphs: chapter.paragraphs.map((text, paragraphIndex) => ({
				id: `p${String(paragraphIndex + 1).padStart(4, '0')}`,
				text,
			})),
			notes: [...chapter.notes],
		})),
	}))
}

export async function extractBookFromBuffer(
	input: ExtractBookInput,
): Promise<ExtractBookResult> {
	if (input.format === 'txt') {
		const decoded = decodeTxt(input.bytes, input.encoding)
		const structure = parseTxt(decoded.text, {
			rules: input.headingRules,
			cleanupRules: input.cleanupRules,
		})
		return {
			status: 'ready',
			format: 'txt',
			encoding: decoded.encoding,
			metadata: {},
			volumes: structure.volumes,
			findings: structure.findings,
			epubFindings: [],
			illustrations: [],
		}
	}

	if (input.format === 'md' || input.format === 'markdown') {
		const extracted = extractMarkdown(input.bytes)
		return {
			status: 'ready',
			format: 'md',
			metadata: extracted.book.metadata,
			volumes: toTxtVolumes(extracted.book.volumes),
			findings: [],
			epubFindings: [],
			illustrations: [],
		}
	}

	if (input.format === 'epub') {
		const extracted = await extractEpub(input.bytes)
		return {
			status: 'ready',
			format: 'epub',
			book: extracted.book,
			metadata: extracted.book.metadata,
			volumes: toTxtVolumes(extracted.book.volumes),
			findings: [],
			epubFindings: extracted.findings,
			illustrations: extracted.book.illustrations,
			navigation: extracted.book.navigation,
		}
	}

	if (input.format === 'docx') {
		const extracted = await extractDocx(input.bytes)
		if (extracted.status === 'unsupported') {
			return extracted
		}
		return {
			status: 'ready',
			format: 'docx',
			book: extracted.book,
			metadata: extracted.book.metadata,
			volumes: toTxtVolumes(extracted.book.volumes),
			findings: [],
			epubFindings: [],
			illustrations:
				extracted.book.format === 'docx' ? extracted.book.illustrations : [],
		}
	}

	const extracted = await extractPdf(input.bytes)
	if (extracted.status === 'unsupported') {
		return extracted
	}
	return {
		status: 'ready',
		format: 'pdf',
		metadata: extracted.book.metadata,
		volumes: toTxtVolumes(extracted.book.volumes),
		findings: [],
		epubFindings: [],
		illustrations: [],
	}
}

export async function importSourceIntoProject(
	project: DomainProject,
	input: ImportSourceInput,
): Promise<ImportSourceResult> {
	const extracted = await extractBookFromBuffer(input)
	if (extracted.status === 'unsupported') {
		return extracted
	}

	const originalPath = projectFiles.original(extracted.format)
	await project.writeFile(originalPath, input.bytes)

	const chapters: ImportedChapterSummary[] = []
	let seq = 0

	if (input.workId && !project.store.getWork(input.workId)) {
		project.store.upsertWork({
			workId: input.workId,
			volumeId: extracted.volumes[0]?.volumeId ?? 'v0001',
			title: input.title ?? extracted.metadata.title ?? 'Untitled',
		})
	}

	const owner = (vol: string, index: number) =>
		input.workForVolume?.(vol, index) ?? input.workId
	for (const [index, volume] of extracted.volumes.entries()) {
		const target = owner(volume.volumeId, index)
		if (target && input.workForVolume) {
			seq = 0
			if (!project.store.getWork(target))
				project.store.upsertWork({
					workId: target,
					volumeId: volume.volumeId,
					title: input.title ?? volume.title,
				})
		}
		for (const chapter of volume.chapters) {
			seq += 1
			const textPath = projectFiles.chapterText(chapter.chapterId)
			const notesPath = projectFiles.chapterNotes(chapter.chapterId)
			const textBody =
				chapter.paragraphs.map((paragraph) => paragraph.text).join('\n\n') +
				(chapter.paragraphs.length ? '\n' : '')
			const notesBody =
				chapter.notes.join('\n') + (chapter.notes.length ? '\n' : '')

			await project.writeFile(textPath, textBody)
			await project.writeFile(notesPath, notesBody)

			if (target) {
				project.store.upsertChapter({
					workId: target,
					chapterId: chapter.chapterId,
					volumeId: volume.volumeId,
					title: chapter.title,
					seq,
				})
			}
			chapters.push({
				volumeId: volume.volumeId,
				chapterId: chapter.chapterId,
				title: chapter.title,
				seq,
				textPath,
				notesPath,
				paragraphCount: chapter.paragraphs.length,
				noteCount: chapter.notes.length,
			})
		}
	}

	if (input.workId) {
		const images = extracted.book
			? await extractBookIllustrations(input.bytes, extracted.book)
			: undefined
		if (images) {
			for (const illustration of images.illustrations)
				await project.writeFile(illustration.cachePath, illustration.image)
		}
		const workId = input.workId
		indexImportedSource(
			project.database,
			extracted.volumes.map((volume, index) => ({
				...volume,
				workId: owner(volume.volumeId, index) ?? workId,
			})),
			images?.illustrations,
		)
	}
	return {
		status: 'ready',
		format: extracted.format,
		originalPath,
		encoding: extracted.encoding,
		metadata: extracted.metadata,
		volumes: extracted.volumes,
		chapters,
		findings: extracted.findings,
		epubFindings: extracted.epubFindings,
		illustrations: extracted.illustrations,
		navigation: extracted.navigation,
	}
}
