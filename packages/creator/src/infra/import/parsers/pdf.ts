import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
	GlobalWorkerOptions,
	getDocument,
} from 'pdfjs-dist/legacy/build/pdf.mjs'
import { PdfImportError } from './errors'
import { annotation, headingRules, noteLine, parseTxt } from './txt'
import type { ImportExtraction } from './types'

const require = createRequire(import.meta.url)
const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'))
const pdfDirUrl = (name: string) =>
	`${pathToFileURL(join(pdfRoot, name)).href}/`
GlobalWorkerOptions.workerSrc = pathToFileURL(
	join(pdfRoot, 'legacy/build/pdf.worker.mjs'),
).href

// pdfjs-dist checks `process.type === 'browser'` for Node mode, so Electron's
// utilityProcess (`process.type === 'utility'`) falls back to browser fetch
// and fails to read local CMap/font/wasm assets. Read them via node:fs.
class LocalBinaryDataFactory {
	readonly #urls: Partial<
		Record<'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl', string>
	>

	constructor(urls: {
		cMapUrl?: string | null
		standardFontDataUrl?: string | null
		wasmUrl?: string | null
	}) {
		this.#urls = {
			cMapUrl: urls.cMapUrl ?? undefined,
			standardFontDataUrl: urls.standardFontDataUrl ?? undefined,
			wasmUrl: urls.wasmUrl ?? undefined,
		}
	}

	async fetch({
		kind,
		filename,
	}: {
		kind: 'cMapUrl' | 'standardFontDataUrl' | 'wasmUrl'
		filename: string
	}): Promise<Uint8Array> {
		const base = this.#urls[kind]
		if (!base)
			throw new Error(`Ensure that the \`${kind}\` API parameter is provided.`)
		const target = new URL(filename, base)
		if (!target.href.startsWith(base))
			throw new Error(`Invalid ${kind} asset path: ${filename}`)
		return new Uint8Array(await readFile(fileURLToPath(target)))
	}
}

interface Line {
	text: string
	x: number
	y: number
	height: number
	page: number
	spacing: number
	left: number
	zone?: 'top' | 'bottom'
}

function lineSpacing(lines: Line[]) {
	const gaps = lines
		.slice(1)
		.map((line, i) => Math.abs(line.y - lines[i].y))
		.filter((gap) => gap > 0)
		.sort((a, b) => a - b)
	return (
		gaps[Math.floor((gaps.length - 1) / 2)] ?? (lines[0]?.height ?? 12) * 1.5
	)
}

function pageLayout(lines: Line[]) {
	const spacing = lineSpacing(lines.length >= 4 ? lines.slice(1, -1) : lines)
	if (lines.length > 1) {
		if (Math.abs(lines[0].y - lines[1].y) > spacing * 1.5) lines[0].zone = 'top'
		const last = lines.length - 1
		if (Math.abs(lines[last].y - lines[last - 1].y) > spacing * 1.5)
			lines[last].zone = 'bottom'
	}
	const body = lines.filter((line) => !line.zone)
	const left = Math.min(...body.map((line) => line.x))
	const bodySpacing = lineSpacing(body)
	return lines.map((line) => ({ ...line, left, spacing: bodySpacing }))
}

const heading = (text: string) =>
	headingRules.some(
		(rule) => rule.enable && rule.kind !== 'exclude' && rule.pattern.test(text),
	)

function mergeLines(lines: Line[]) {
	const paragraphs: string[] = []
	// Note/watermark classification tests the shared TXT line rules directly
	// instead of running the full parser per line as a classifier probe.
	// An annotation line opens a note block (it continues across soft wraps);
	// a watermark line is always standalone and never opens one.
	const notes = lines.map((line) => noteLine(line.text))
	const noteBlocks = lines.map((line) => annotation.test(line.text))
	let noteParagraph = false
	let noteHeight = 0
	for (const [i, line] of lines.entries()) {
		const previous = lines[i - 1]
		const boundary =
			!previous ||
			notes[i] ||
			(notes[i - 1] && !noteBlocks[i - 1]) ||
			(noteParagraph && previous.page !== line.page) ||
			(noteParagraph &&
				Math.abs(line.height - noteHeight) > Math.max(0.5, noteHeight * 0.1)) ||
			heading(line.text) ||
			heading(previous.text) ||
			/[。！？…」』”".!?][\s）)\]’']*$/u.test(previous.text) ||
			line.x - line.left > line.height * 0.8 ||
			(previous.page === line.page &&
				Math.abs(previous.y - line.y) > line.spacing * 1.5)
		if (boundary) {
			paragraphs.push(line.text)
			noteParagraph = notes[i]
			noteHeight = line.height
		} else {
			const last = paragraphs.length - 1
			if (/[A-Za-z]-$/u.test(paragraphs[last]) && /^[a-z]/u.test(line.text))
				paragraphs[last] = paragraphs[last].slice(0, -1) + line.text
			else
				paragraphs[last] +=
					/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u.test(
						paragraphs[last],
					) ||
					/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(
						line.text,
					)
						? line.text
						: ` ${line.text}`
		}
	}
	return paragraphs.join('\n\n')
}

function stripPageNumbers(lines: Line[]) {
	const sequences = new Map<string, Set<number>>()
	const key = (line: Line) => `${line.zone}:${Number(line.text) - line.page}`
	for (const line of lines) {
		if (!line.zone || !/^\d+$/u.test(line.text)) continue
		const sequence = sequences.get(key(line)) ?? new Set<number>()
		sequence.add(line.page)
		sequences.set(key(line), sequence)
	}
	return lines.filter((line, i) => {
		const edge =
			lines[i - 1]?.page !== line.page || lines[i + 1]?.page !== line.page
		if (edge && /^(?:[-–—]\s*\d+\s*[-–—]|第\s*\d+\s*[页頁])$/u.test(line.text))
			return false
		if (!line.zone) return true
		if (!/^\d+$/u.test(line.text)) return true
		return (sequences.get(key(line))?.size ?? 0) < 3
	})
}

function stripRunningEdges(lines: Line[]) {
	const tops = new Map<number, Line>()
	const bottoms = new Map<number, Line>()
	for (const line of lines) {
		if (line.zone === 'top') tops.set(line.page, line)
		if (line.zone === 'bottom') bottoms.set(line.page, line)
	}
	let latestHeading: string | undefined
	return lines.filter((line) => {
		if (line.zone && line.text === latestHeading) return false
		for (const edges of [tops, bottoms]) {
			if (edges.get(line.page) !== line) continue
			const previous = edges.get(line.page - 1)?.text === line.text
			const next = edges.get(line.page + 1)?.text === line.text
			if (
				(previous || next) &&
				!(edges === tops && !previous && heading(line.text))
			)
				return false
		}
		if (heading(line.text)) latestHeading = line.text
		return true
	})
}

export async function extractPdf(bytes: Uint8Array): Promise<ImportExtraction> {
	const task = getDocument({
		data: Uint8Array.from(bytes),
		cMapUrl: pdfDirUrl('cmaps'),
		standardFontDataUrl: pdfDirUrl('standard_fonts'),
		wasmUrl: pdfDirUrl('wasm'),
		BinaryDataFactory: LocalBinaryDataFactory,
		useWorkerFetch: false,
		disableFontFace: true,
		useSystemFonts: false,
		isOffscreenCanvasSupported: false,
		isImageDecoderSupported: false,
	})
	try {
		const document = await task.promise
		const lines: Line[] = []
		for (let number = 1; number <= document.numPages; number++) {
			const page = await document.getPage(number)
			try {
				const { items } = await page.getTextContent()
				const pageLines: Line[] = []
				let current: Line | undefined
				for (const item of items) {
					if (!('str' in item)) continue
					if (
						!current ||
						Math.abs(current.y - item.transform[5]) > item.height * 0.5
					) {
						current = {
							text: '',
							x: item.transform[4],
							y: item.transform[5],
							height: item.height,
							page: number,
							spacing: 0,
							left: 0,
						}
						pageLines.push(current)
					}
					current.text += item.str
					if (item.hasEOL) current = undefined
				}
				const nonempty = pageLines.filter((line) => {
					line.text = line.text.trim()
					return line.text.length
				})
				lines.push(...pageLayout(nonempty))
			} finally {
				page.cleanup()
			}
		}
		const text = mergeLines(stripRunningEdges(stripPageNumbers(lines)))
		if (!text.trim())
			return {
				status: 'unsupported',
				format: 'pdf',
				reason: 'no_extractable_text',
			}
		const { info } = await document.getMetadata()
		const title = (info as { Title?: string }).Title?.trim()
		const author = (info as { Author?: string }).Author?.trim()
		const structure = parseTxt(text)
		const volumes = structure.volumes.flatMap((volume) => {
			const chapters = volume.chapters
				.filter((chapter) => chapter.paragraphs.length)
				.map((chapter) => ({
					title: chapter.title,
					paragraphs: chapter.paragraphs.map(({ text }) => text),
					notes: chapter.notes,
				}))
			return chapters.length ? [{ title: volume.title, chapters }] : []
		})
		if (!volumes.length)
			throw new PdfImportError('no_body_text', 'PDF 无可导入的正文')
		return {
			status: 'ready',
			book: {
				format: 'pdf',
				metadata: {
					...(title ? { title } : {}),
					...(author ? { author } : {}),
				},
				volumes,
			},
		}
	} finally {
		await task.destroy()
	}
}
