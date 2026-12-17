import { posix } from 'node:path'
import { type FileEntry, Uint8ArrayReader, ZipReader } from '@zip.js/zip.js'
import { EpubImportError } from '../errors'
import { isUnsafeArchivePath } from '../paths'
import type { ExtractedBook, ImportExtraction } from '../types'
import { all, children, type Element, text, xml } from './xml'

export type EpubBook = Extract<ExtractedBook, { format: 'epub' }>
type Location = EpubBook['illustrations'][number]
interface Block {
	text: string
	heading: boolean
	note?: boolean
	image?: string
}
interface Document {
	path: string
	blocks: Block[]
	anchors: Map<string, number>
}
interface Marker {
	doc: number
	block: number
	title: string
	volume?: string
}

const chapterKeyword =
	/^(?:第.{1,12}[章节回卷]|chapter\b|序|楔子|尾[聲声]|番外|后[記记])/i

// The Markdown front-matter rule recognizes the same TOC titles. Here they
// only classify a group label; they do not exclude content.
const contentsHeading = /^(?:目录|目錄|目次|contents|table of contents)$/i

function archivePath(path: string) {
	if (!path || isUnsafeArchivePath(path))
		throw new EpubImportError('invalid_epub', 'Unsafe EPUB archive path')
	return path
}

function resolve(base: string, href: string) {
	if (/^(?:[a-z][a-z\d+.-]*:|\/|\\)/i.test(href))
		throw new EpubImportError(
			'invalid_epub',
			'External EPUB reference is not supported',
		)
	const [file, fragment = ''] = href.split('#')
	const decoded = decodeURIComponent(file)
	if (/[?#\\]/.test(decoded))
		throw new EpubImportError('invalid_epub', 'Unsafe EPUB reference')
	return {
		path: archivePath(file ? posix.join(posix.dirname(base), decoded) : base),
		fragment: decodeURIComponent(fragment),
	}
}

// The archive is opened once and every entry is read lazily, one at a time,
// so peak memory is the retained images plus a single decompressed entry
// rather than the whole book. There is no whole-archive size cap; the
// zip-bomb guards are the per-entry and cumulative uncompressed-size limits
// enforced while streaming each entry out.
interface Archive {
	read(path: string): Promise<Uint8Array>
	has(path: string): boolean
	close(): Promise<void>
}

const ENTRY_EXPANSION_LIMIT = 16 * 1024 * 1024
const TOTAL_EXPANSION_LIMIT = 128 * 1024 * 1024

async function archive(bytes: Uint8Array): Promise<Archive> {
	const reader = new ZipReader(new Uint8ArrayReader(bytes))
	const entries = new Map<string, FileEntry>()
	try {
		const list = await reader.getEntries()
		if (list.length > 4096)
			throw new EpubImportError(
				'epub_limit_exceeded',
				'EPUB entry limit exceeded',
			)
		let total = 0
		for (const entry of list) {
			if (entry.directory) continue
			if (entry.symlink)
				throw new EpubImportError('invalid_epub', 'Symlink EPUB entry')
			const path = archivePath(entry.filename)
			total += entry.uncompressedSize
			if (
				entry.uncompressedSize > ENTRY_EXPANSION_LIMIT ||
				total > TOTAL_EXPANSION_LIMIT
			)
				throw new EpubImportError(
					'epub_limit_exceeded',
					'EPUB expansion limit exceeded',
				)
			if (entry.encrypted)
				throw new EpubImportError('epub_encrypted', 'Encrypted EPUB entry')
			if (entries.has(path))
				throw new EpubImportError('invalid_epub', 'Duplicate EPUB entry')
			entries.set(path, entry)
		}
	} catch (error) {
		// Cleanup on the failure path: the entry error itself propagates via
		// the rethrow below; closing the reader is best-effort and its own
		// failure is recorded, never silent.
		try {
			await reader.close()
		} catch (closeError) {
			console.warn('EPUB reader close failed during error cleanup', closeError)
		}
		// zip.js rejects hostile entry names (absolute paths, `..` traversal)
		// at the central-directory level with its own untyped error; every
		// failure of archive enumeration or validation surfaces as the typed
		// domain error instead.
		if (error instanceof EpubImportError) throw error
		throw new EpubImportError(
			'invalid_epub',
			`Invalid EPUB archive: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		)
	}
	return {
		has: (path) => entries.has(path),
		// Entries are streamed out of the archive one at a time; the writer
		// re-checks the expansion cap as bytes arrive because a hostile or
		// corrupt archive can lie about the directory uncompressed size.
		async read(path) {
			const entry = entries.get(path)
			if (!entry)
				throw new EpubImportError('invalid_epub', `Missing EPUB entry: ${path}`)
			const chunks: Uint8Array[] = []
			let received = 0
			const writer = new WritableStream<Uint8Array>({
				write(chunk) {
					received += chunk.byteLength
					if (received > ENTRY_EXPANSION_LIMIT)
						throw new EpubImportError(
							'epub_limit_exceeded',
							'EPUB expansion limit exceeded',
						)
					chunks.push(chunk)
				},
			})
			try {
				await entry.getData(writer)
			} catch (error) {
				if (error instanceof EpubImportError) throw error
				throw new EpubImportError(
					'invalid_epub',
					`Unreadable EPUB entry: ${path}`,
					{ cause: error },
				)
			}
			const data = new Uint8Array(received)
			let offset = 0
			for (const chunk of chunks) {
				data.set(chunk, offset)
				offset += chunk.byteLength
			}
			return data
		},
		close: () => reader.close(),
	}
}

function document(path: string, root: Element): Document {
	const blocks: Block[] = []
	const anchors = new Map<string, number>()
	const visit = (node: Element) => {
		if (
			/(?:^|\s)(?:footnote|endnote|doc-footnote|doc-endnote|copyright-page)(?:\s|$)/.test(
				node.attrs['epub:type'] ?? node.attrs.role ?? '',
			)
		) {
			const value = text(node)
			if (value) blocks.push({ text: value, heading: false, note: true })
			return
		}
		if (
			['head', 'script', 'style', 'nav', 'aside'].includes(node.name) ||
			/(?:^|\s)(?:footnote|endnote|noteref)(?:\s|$)/.test(
				node.attrs['epub:type'] ?? node.attrs.role ?? '',
			)
		)
			return
		if (node.attrs.id) anchors.set(node.attrs.id, blocks.length)
		if (node.name === 'img' || node.name === 'image') {
			const href = node.attrs.src ?? node.attrs.href ?? node.attrs['xlink:href']
			if (href)
				blocks.push({
					text: '',
					heading: false,
					image: resolve(path, href).path,
				})
			return
		}
		if (
			['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(node.name) ||
			(['div', 'li', 'blockquote', 'body'].includes(node.name) &&
				!children(node).some((child) =>
					[
						'p',
						'div',
						'li',
						'blockquote',
						'section',
						'article',
						'h1',
						'h2',
						'h3',
						'h4',
						'h5',
						'h6',
					].includes(child.name),
				))
		) {
			for (const element of node.children
				.filter((child) => typeof child !== 'string')
				.flatMap((child) => [
					child,
					...all(child, 'span'),
					...all(child, 'a'),
				])) {
				if (element.attrs.id) anchors.set(element.attrs.id, blocks.length)
			}
			const plain = (element: Element): string =>
				element.children
					.map((child) => {
						if (typeof child === 'string') return child.replace(/\s+/g, ' ')
						if (
							['aside', 'script', 'style'].includes(child.name) ||
							/(?:note|noteref)/.test(child.attrs['epub:type'] ?? '')
						)
							return ''
						return child.name === 'br' ? '\n' : plain(child)
					})
					.join('')
			for (const paragraph of plain(node)
				.split(/\n+/)
				.map((value) => value.replace(/\s+/g, ' ').trim())
				.filter(Boolean))
				blocks.push({
					text: paragraph,
					heading: /^h[12]$/.test(node.name),
				})
			// 文内 HTML 图片与 SVG 图片可能交错，按文档顺序绑定到原段。
			const visitImages = (parent: Element) => {
				for (const child of parent.children) {
					if (typeof child === 'string') continue
					if (child.name === 'img' || child.name === 'image') visit(child)
					else visitImages(child)
				}
			}
			visitImages(node)
			return
		}
		let inline: Element['children'] = []
		const flush = () => {
			if (inline.length) visit({ name: 'p', attrs: {}, children: inline })
			inline = []
		}
		for (const child of node.children) {
			if (
				typeof child === 'string' ||
				[
					'a',
					'span',
					'em',
					'strong',
					'b',
					'i',
					'ruby',
					'rt',
					'br',
					'img',
					'image',
				].includes(child.name)
			) {
				inline.push(child)
			} else {
				flush()
				visit(child)
			}
		}
		flush()
	}
	visit(all(root, 'body')[0] ?? root)
	return { path, blocks, anchors }
}

export interface EpubFinding {
	code: 'epub_nav_parse_failed' | 'epub_nav_bad_href'
	note: string
}

export interface EpubExtraction {
	status: 'ready'
	book: EpubBook
	images: Map<string, Uint8Array>
	/** Extraction problems that degraded the import without failing it. */
	findings: EpubFinding[]
}

export async function extractEpub(
	bytes: Uint8Array,
): Promise<EpubExtraction & ImportExtraction> {
	const findings: EpubFinding[] = []
	const files = await archive(bytes)
	try {
		const readXml = async (path: string) =>
			xml(
				new TextDecoder('utf-8', { fatal: true }).decode(
					await files.read(path),
				),
			)
		const rootfile = all(await readXml('META-INF/container.xml'), 'rootfile')[0]
			?.attrs['full-path']
		if (!rootfile)
			throw new EpubImportError('invalid_epub', 'Missing EPUB rootfile')
		const opfPath = archivePath(rootfile)
		const opf = await readXml(opfPath)
		const manifest: (Record<string, string> & { path: string })[] = all(
			opf,
			'item',
		).map((item) => ({
			...item.attrs,
			path: resolve(opfPath, item.attrs.href).path,
		}))
		const docs: Document[] = []
		for (const ref of all(opf, 'itemref').filter(
			(ref) => ref.attrs.linear !== 'no',
		)) {
			const item = manifest.find((item) => item.id === ref.attrs.idref)
			if (!item)
				throw new EpubImportError('invalid_epub', 'Missing EPUB spine item')
			docs.push(document(item.path, await readXml(item.path)))
		}
		if (
			!docs.some((doc) => doc.blocks.some((block) => block.text && !block.note))
		)
			throw new EpubImportError('epub_no_text', 'EPUB has no extractable text')
		const locate = (
			base: string,
			href: string,
			title: string,
			volume?: string,
		): Marker | undefined => {
			try {
				const target = resolve(base, href)
				const doc = docs.findIndex((doc) => doc.path === target.path)
				if (doc < 0) return
				const block = target.fragment
					? docs[doc].anchors.get(target.fragment)
					: 0
				if (block === undefined) return
				return { doc, block, title: title || target.path, volume }
			} catch (error) {
				// Only the reference validation failure is an expected navigation
				// defect; it degrades to a wizard finding (visible result). Any
				// other error is a real defect and propagates.
				if (!(error instanceof EpubImportError)) throw error
				findings.push({
					code: 'epub_nav_bad_href',
					note: `EPUB 目录条目路径无效（${href}）：${error.message}`,
				})
				return
			}
		}
		const navigation = async (kind: 'nav' | 'ncx'): Promise<Marker[]> => {
			const item =
				kind === 'nav'
					? manifest.find((item) =>
							item.properties?.split(/\s+/).includes('nav'),
						)
					: (manifest.find(
							(item) => item.id === all(opf, 'spine')[0]?.attrs.toc,
						) ??
						manifest.find(
							(item) => item['media-type'] === 'application/x-dtbncx+xml',
						))
			if (!item || !files.has(item.path)) return []
			try {
				const root = await readXml(item.path)
				const markers: Marker[] = []
				const walk = (node: Element, volume?: string) => {
					if (node.name === (kind === 'nav' ? 'li' : 'navPoint')) {
						const label =
							kind === 'nav'
								? children(node).find((child) =>
										['a', 'span'].includes(child.name),
									)
								: children(node).find((child) => child.name === 'navLabel')
						const href =
							kind === 'nav'
								? label?.attrs.href
								: children(node).find((child) => child.name === 'content')
										?.attrs.src
						const title = label ? text(label) : ''
						const nested =
							all(node, kind === 'nav' ? 'li' : 'navPoint').length > 0
						if (href && !nested) {
							const marker = locate(item.path, href, title, volume)
							if (marker) markers.push(marker)
						}
						if (nested && title && !contentsHeading.test(title)) volume = title
					}
					for (const child of children(node)) walk(child, volume)
				}
				if (kind === 'nav') {
					const toc = all(root, 'nav').find((node) =>
						(node.attrs['epub:type'] ?? '').split(/\s+/).includes('toc'),
					)
					if (toc) walk(toc)
				} else for (const map of all(root, 'navMap')) walk(map)
				return markers
			} catch (error) {
				// A malformed navigation document degrades chaptering to the
				// heading/spine inference chain — a documented product behavior —
				// and the failure reaches the import wizard as a visible finding.
				// Only the typed extraction failures are expected input defects;
				// defects in the navigation walker itself propagate.
				if (!(error instanceof EpubImportError)) throw error
				findings.push({
					code: 'epub_nav_parse_failed',
					note: `EPUB ${kind === 'nav' ? '导航' : 'NCX 目录'}解析失败（${error.message}），章节结构已按标题或书脊推断`,
				})
				return []
			}
		}
		let method: EpubBook['navigation'] = 'nav'
		let markers = await navigation('nav')
		if (!markers.length) {
			method = 'ncx'
			markers = await navigation('ncx')
		}
		if (!markers.length) {
			method = 'heading'
			const hasSignal = (block: Block) =>
				block.heading && chapterKeyword.test(block.text)
			const proseDocs = docs.filter((doc) =>
				doc.blocks.some((block) => block.text && !block.note),
			)
			if (
				docs.filter((doc) => doc.blocks.some(hasSignal)).length >=
				Math.max(1, proseDocs.length / 2)
			) {
				markers = docs.flatMap((doc, index) => {
					const headings = doc.blocks.flatMap((block, offset) =>
						hasSignal(block)
							? [{ doc: index, block: offset, title: block.text }]
							: [],
					)
					if (headings.length) {
						if (
							doc === proseDocs[0] &&
							doc.blocks
								.slice(0, headings[0].block)
								.some((block) => block.text && !block.note)
						)
							headings.unshift({ doc: index, block: 0, title: '前言' })
						else headings[0].block = 0
					}
					return headings.length
						? headings
						: [
								{
									doc: index,
									block: 0,
									title:
										doc.blocks.find((block) => block.heading)?.text ?? doc.path,
								},
							]
				})
			}
		}
		if (!markers.length) {
			method = 'spine'
			markers = docs.map((doc, index) => ({
				doc: index,
				block: 0,
				title: doc.path,
			}))
		}
		markers.sort((a, b) => a.doc - b.doc || a.block - b.block)
		markers = markers.filter(
			(marker, index) =>
				!index ||
				marker.doc !== markers[index - 1].doc ||
				marker.block !== markers[index - 1].block,
		)
		if (markers[0].doc || markers[0].block)
			markers.unshift({ doc: 0, block: 0, title: '前言' })
		const book: EpubBook = {
			format: 'epub',
			navigation: method,
			metadata: {},
			volumes: [],
			illustrations: [],
		}
		const title = all(opf, 'title')[0]
		const author = all(opf, 'creator').map(text).filter(Boolean).join('、')
		if (author) book.metadata.author = author
		const language = all(opf, 'language')[0]
		if (title && text(title)) book.metadata.title = text(title)
		if (language && text(language)) book.metadata.language = text(language)
		const images = new Map<string, Uint8Array>()
		// Image entries are the only bytes kept long-term: they feed the wizard
		// thumbnails and the screening vision calls. Everything textual is
		// parsed and released entry by entry.
		const readImage = async (path: string) => {
			if (images.has(path)) return
			if (!files.has(path))
				throw new EpubImportError('invalid_epub', `Missing EPUB image: ${path}`)
			images.set(path, await files.read(path))
		}
		const leadingNotes: string[] = []
		for (const [index, marker] of markers.entries()) {
			const next = markers[index + 1]
			const blocks = docs.flatMap((doc, docIndex) =>
				doc.blocks.filter(
					(_, block) =>
						(docIndex > marker.doc ||
							(docIndex === marker.doc && block >= marker.block)) &&
						(!next ||
							docIndex < next.doc ||
							(docIndex === next.doc && block < next.block)),
				),
			)
			const paragraphs = blocks
				.filter((block) => block.text && !block.note)
				.map((block) => block.text)
			if (!paragraphs.length) {
				const volume = Math.max(0, book.volumes.length - 1)
				const chapter = Math.max(
					0,
					(book.volumes[volume]?.chapters.length ?? 1) - 1,
				)
				for (const block of blocks) {
					if (!block.image) continue
					await readImage(block.image)
					book.illustrations.push({
						archivePath: block.image,
						volume,
						chapter,
					})
				}
				const notes = blocks
					.filter((block) => block.note)
					.map((block) => block.text)
				const target = book.volumes[volume]?.chapters[chapter]
				if (target) target.notes.push(...notes)
				else leadingNotes.push(...notes)
				continue
			}
			const volumeTitle = marker.volume ?? '正文'
			if (book.volumes.at(-1)?.title !== volumeTitle)
				book.volumes.push({ title: volumeTitle, chapters: [] })
			const volume = book.volumes.length - 1
			const chapter = book.volumes[volume].chapters.length
			book.volumes[volume].chapters.push({
				title: marker.title,
				paragraphs,
				notes: [
					...leadingNotes.splice(0),
					...blocks.filter((block) => block.note).map((block) => block.text),
				],
			})
			let paragraph = -1
			// 同一原段的 SVG 和 HTML 可能引用同一资源。跨段、跨章的再次出现保留各自出处。
			const placed = new Set<string>()
			for (const block of blocks) {
				if (block.text && !block.note) {
					paragraph++
					placed.clear()
				}
				if (!block.image || placed.has(block.image)) continue
				placed.add(block.image)
				await readImage(block.image)
				const location: Location = {
					archivePath: block.image,
					volume,
					chapter,
					paragraph: Math.max(0, paragraph),
					...(paragraph < 0 ? { position: 'before' as const } : {}),
				}
				book.illustrations.push(location)
			}
		}
		for (const item of manifest) {
			if (!item['media-type']?.startsWith('image/') || images.has(item.path))
				continue
			await readImage(item.path)
			book.illustrations.push({
				archivePath: item.path,
				volume: 0,
				chapter: 0,
			})
		}
		return { status: 'ready', book, images, findings }
	} finally {
		await files.close()
	}
}
