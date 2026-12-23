import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { ImportFailureError, importFailure } from '../../app/import-errors'
import type { ImportExtraction } from '../../contract/import'
import {
	decodeTxt,
	detectTxtEncoding,
	extractDocx,
	extractEpub,
	extractMarkdown,
	extractPdf,
	parseTxt,
	type TxtEncoding,
	TxtEncodingError,
	type TxtStructure,
	type TxtVolume,
} from '../../infra/import'
import type { ImportWizardView, ParsedSource } from './types'

const genericVolumeTitles: Record<string, true> = {
	'': true,
	正文: true,
	全文: true,
	contents: true,
	内容: true,
	第一卷: true,
	前言: true,
}

export function detectSourceFormat(
	sourcePath: string,
): ImportWizardView['format'] | undefined {
	const extension = extname(sourcePath).toLowerCase()
	const format =
		extension === '.md' || extension === '.markdown'
			? 'markdown'
			: extension.slice(1)
	if (['txt', 'epub', 'markdown', 'docx', 'pdf'].includes(format))
		return format as ImportWizardView['format']
	return undefined
}

export function fileStem(sourcePath: string) {
	const name = basename(sourcePath)
	const ext = extname(name)
	return (ext ? name.slice(0, -ext.length) : name).trim() || name
}

export function folderName(title: string) {
	return (
		title
			.trim()
			.replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
			.replace(/[. ]+$/, '') || 'novelive'
	)
}

export async function parseOneSource(
	sourcePath: string,
	encoding: TxtEncoding | undefined,
	signal: AbortSignal | undefined,
): Promise<
	| { status: 'ok'; source: ParsedSource }
	| {
			status: 'encoding'
			candidates: {
				encoding: TxtEncoding
				preview: string
				confidence: number
			}[]
	  }
	| { status: 'unsupported'; format: 'pdf'; reason: 'no_extractable_text' }
	| ReturnType<typeof importFailure>
> {
	const format = detectSourceFormat(sourcePath)
	if (!format)
		return importFailure(
			extname(sourcePath).slice(1) || 'txt',
			new ImportFailureError('unsupported_source_format', '不支持的原文格式'),
		)
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	const bytes = await readFile(sourcePath)
	if (signal?.aborted) throw { code: 'cancelled', message: '已取消' }
	if (format === 'txt') {
		if (!encoding) {
			const candidates = detectTxtEncoding(bytes)
			if (!candidates.length)
				return importFailure(
					'txt',
					new ImportFailureError('unknown_encoding', '无法识别原文编码'),
				)
			if (candidates.length > 1)
				return {
					status: 'encoding',
					candidates: candidates.map(({ encoding, preview, score }) => ({
						confidence:
							Math.exp(score) /
							candidates.reduce((sum, c) => sum + Math.exp(c.score), 0),
						encoding,
						preview,
					})),
				}
		}
		let decoded: ReturnType<typeof decodeTxt>
		try {
			decoded = decodeTxt(bytes, encoding)
		} catch (error) {
			if (error instanceof TxtEncodingError)
				return importFailure(
					format,
					new ImportFailureError(error.code, error.message),
				)
			throw error
		}
		const structure = parseTxt(decoded.text)
		return {
			status: 'ok',
			source: {
				sourcePath,
				format,
				bytes,
				encoding: decoded.encoding,
				structure,
				findings: [],
			},
		}
	}
	let extraction: ImportExtraction
	try {
		extraction = await {
			epub: extractEpub,
			markdown: (content: Uint8Array) =>
				extractMarkdown(content, { includeAuthor: true }),
			docx: extractDocx,
			pdf: extractPdf,
		}[format](bytes)
	} catch (error) {
		return importFailure(format, error)
	}
	if (extraction.status === 'unsupported') return extraction
	const book = extraction.book
	const findings: { note: string }[] = []
	if (format === 'epub' && 'findings' in extraction) {
		findings.push(
			...(extraction.findings as { note: string }[]).map(({ note }) => ({
				note,
			})),
		)
	}
	let chapterIndex = 0
	const structure: TxtStructure = {
		findings: [],
		volumes: book.volumes.map((volume, v) => ({
			volumeId: `v${String(v + 1).padStart(4, '0')}`,
			title: volume.title,
			chapters: volume.chapters.map((chapter) => ({
				chapterId: `ch${String(++chapterIndex).padStart(4, '0')}`,
				title: chapter.title,
				line: chapterIndex,
				paragraphs: chapter.paragraphs.map((text, p) => ({
					id: `p${String(p + 1).padStart(4, '0')}`,
					text,
				})),
				notes: chapter.notes,
			})),
		})),
	}
	return {
		status: 'ok',
		source: {
			sourcePath,
			format,
			bytes,
			book,
			structure,
			findings,
		},
	}
}

/** 整本只有一卷、卷名又是解析时随手起的，就用作品名。 */
export const volumeTitleOr = (
	volume: { title: string },
	count: number,
	workTitle: string,
) =>
	!volume.title.trim() ||
	(count === 1 && genericVolumeTitles[volume.title.trim().toLowerCase()])
		? workTitle
		: volume.title

/** 整本只有一卷或一章、名字又是解析时随手起的，就用作品名，不让「正文」当章名出现在画面上。 */
export function nameLoneParts({ volumes }: TxtStructure, workTitle: string) {
	const [volume] = volumes
	if (!workTitle || volumes.length !== 1) return
	volume.title = volumeTitleOr(volume, 1, workTitle)
	const [chapter] = volume.chapters
	if (volume.chapters.length === 1 && chapter.title === '正文')
		chapter.title = workTitle
}

export function combineStructures(sources: readonly ParsedSource[]): {
	structure: TxtStructure
	volumeOffsets: number[]
	chapterOffsets: number[]
} {
	const multi = sources.length > 1
	const volumes: TxtVolume[] = []
	const findings: TxtStructure['findings'] = []
	const volumeOffsets: number[] = []
	const chapterOffsets: number[] = []
	let volumeCounter = 0
	let chapterCounter = 0
	let lineOffset = 0
	for (const source of sources) {
		volumeOffsets.push(volumeCounter)
		chapterOffsets.push(chapterCounter)
		const stem = fileStem(source.sourcePath)
		const singleVolume = source.structure.volumes.length === 1
		for (const finding of source.structure.findings) {
			findings.push({ ...finding, line: finding.line + lineOffset })
		}
		let maxLineInSource = 0
		for (const volume of source.structure.volumes) {
			volumeCounter++
			const rawTitle = volume.title.trim()
			const volumeTitle =
				multi && singleVolume && genericVolumeTitles[rawTitle.toLowerCase()]
					? stem
					: rawTitle || stem
			const chapters = volume.chapters.map((chapter) => {
				chapterCounter++
				if (chapter.line > maxLineInSource) maxLineInSource = chapter.line
				return {
					...chapter,
					chapterId: `ch${String(chapterCounter).padStart(4, '0')}`,
					line: chapter.line + lineOffset,
				}
			})
			volumes.push({
				volumeId: `v${String(volumeCounter).padStart(4, '0')}`,
				title: volumeTitle,
				chapters,
			})
		}
		lineOffset += Math.max(maxLineInSource, 1) + 10
	}
	return {
		structure: { volumes, findings },
		volumeOffsets,
		chapterOffsets,
	}
}

/**
 * 加入已有系列前的只读结构预览（IMP-7）：把原文（支持多文件）按提取/标题规则拆成
 * 卷与章节，让创作者在确认前看到将要新增的划分。不落盘、不注册。
 */
export async function previewJoinStructure(options: {
	sourcePath: string
	sourcePaths?: string[]
	encoding?: TxtEncoding
	signal?: AbortSignal
}) {
	const paths = options.sourcePaths?.length
		? options.sourcePaths
		: [options.sourcePath]
	const parsedSources: ParsedSource[] = []
	for (const path of paths) {
		const parsed = await parseOneSource(path, options.encoding, options.signal)
		if (parsed.status !== 'ok') return parsed
		parsedSources.push(parsed.source)
	}
	const { structure } = combineStructures(parsedSources)
	return {
		status: 'preview' as const,
		format: parsedSources[0].format,
		volumes: structure.volumes.map((volume) => ({
			title: volume.title,
			chapters: volume.chapters.map((chapter) => chapter.title),
		})),
	}
}
