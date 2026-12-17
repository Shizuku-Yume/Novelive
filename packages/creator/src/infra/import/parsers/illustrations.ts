import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import sharp from 'sharp'
import { DocxImportError } from './docx'
import type { EpubBook, EpubExtraction } from './epub'
import { EpubImportError } from './errors'
import { assertSafeZipEntries } from './paths'
import type { ExtractedBook } from './types'

export interface ExtractedIllustrationAsset {
	id: string
	volume: number
	chapter: number
	paragraph?: number
	position?: 'before' | 'after'
	cachePath: string
	image: Uint8Array
	/** PNG data URL thumbnail; only the first few illustrations carry one. */
	preview?: string
}

export interface IllustrationExtractionFinding {
	note: string
}

/** Thumbnails are generated for at most this many illustrations (document
 * order); every illustration is still extracted and selectable. */
export const ILLUSTRATION_PREVIEW_LIMIT = 120

export async function extractBookIllustrations(
	bytes: Uint8Array,
	book: ExtractedBook,
	offsets: {
		idStart?: number
		volumeOffset?: number
		chapterOffset?: number
		previewRemaining?: number
	} = {},
): Promise<{
	illustrations: ExtractedIllustrationAsset[]
	findings: IllustrationExtractionFinding[]
}> {
	if (book.format !== 'epub' && book.format !== 'docx')
		return { illustrations: [], findings: [] }
	const zip = new ZipReader(new Uint8ArrayReader(bytes))
	try {
		const entries = await zip.getEntries()
		// The archive is opened a second time here, independently of the
		// extraction pass; apply the same zip-slip and symlink rejection (F3b)
		// before any entry is consumed.
		assertSafeZipEntries(entries, (message) =>
			book.format === 'docx'
				? new DocxImportError('invalid_docx', message)
				: new EpubImportError('invalid_epub', message),
		)
		const illustrations: ExtractedIllustrationAsset[] = []
		const findings: IllustrationExtractionFinding[] = []
		const idStart = offsets.idStart ?? 0
		const volumeOffset = offsets.volumeOffset ?? 0
		const chapterOffset = offsets.chapterOffset ?? 0
		const previewLimit = offsets.previewRemaining ?? ILLUSTRATION_PREVIEW_LIMIT
		let previewCount = 0
		for (const location of book.illustrations) {
			const fail = (reason: string) =>
				findings.push({ note: `插图 ${location.archivePath} ${reason}` })
			const entry = entries.find(
				(entry) => entry.filename === location.archivePath && !entry.directory,
			)
			if (!entry || entry.directory) {
				fail('在压缩包中缺失，未导入')
				continue
			}
			if (entry.uncompressedSize > 20 * 1024 * 1024) {
				fail('超过单张插图大小上限，未导入')
				continue
			}
			const source = await entry.getData(new Uint8ArrayWriter(), {
				checkSignature: true,
			})
			let image: Buffer
			let preview: Buffer | undefined
			try {
				image = await sharp(source, { limitInputPixels: 16_000_000 })
					.rotate()
					.resize({
						width: 2048,
						height: 2048,
						fit: 'inside',
						withoutEnlargement: true,
					})
					.png()
					.toBuffer()
				if (previewCount < previewLimit) {
					preview = await sharp(image)
						.resize({
							width: 192,
							height: 192,
							fit: 'inside',
							withoutEnlargement: true,
						})
						.png()
						.toBuffer()
					previewCount++
				}
			} catch (error) {
				// A corrupt or undecodable image does not vanish: it reaches the
				// wizard as a visible finding with the decoder's reason (documented
				// import behavior), instead of pretending the book has fewer illustrations.
				fail(
					`无法解码，未导入（${error instanceof Error ? error.message : String(error)}）`,
				)
				continue
			}
			if (image.length > 16 * 1024 * 1024) {
				fail('转换后超过大小上限，未导入')
				continue
			}
			// An overlarge thumbnail never costs the illustration itself: the
			// image is imported either way, the preview simply stays absent.
			if (preview && preview.length > 256 * 1024) preview = undefined
			// 下一个文件的 idStart 是已成功导入的数量；跳过坏图不能占号并覆盖后续原图。
			const id = `illustration-${idStart + illustrations.length + 1}`
			const cachePath = `source/imports/illustrations/${id}.png`
			illustrations.push({
				id,
				volume: location.volume + volumeOffset,
				chapter: location.chapter + chapterOffset,
				...(location.position ? { position: location.position } : {}),
				...(location.paragraph === undefined
					? {}
					: { paragraph: location.paragraph }),
				cachePath,
				image,
				...(preview
					? { preview: `data:image/png;base64,${preview.toString('base64')}` }
					: {}),
			})
		}
		return { illustrations, findings }
	} finally {
		await zip.close()
	}
}

/** Per-illustration input for screening: the location plus its PNG bytes. */
export interface ScreeningImage {
	location: EpubBook['illustrations'][number]
	png: Uint8Array
	chapter: string | null
	nearby: string
}

export async function decodeScreeningImages(
	extraction: EpubExtraction,
): Promise<ScreeningImage[]> {
	const images: ScreeningImage[] = []
	for (const location of extraction.book.illustrations) {
		const chapter =
			extraction.book.volumes[location.volume].chapters[location.chapter]
		const paragraph = location.paragraph ?? 0
		const nearby =
			location.paragraph === undefined
				? ''
				: chapter.paragraphs
						.slice(Math.max(0, paragraph - 1), paragraph + 2)
						.join('\n')
		const bytes = extraction.images.get(location.archivePath)
		if (!bytes)
			throw new EpubImportError(
				'invalid_epub',
				`Missing EPUB image: ${location.archivePath}`,
			)
		const png = await sharp(bytes).png().toBuffer()
		images.push({
			location,
			png,
			chapter: location.paragraph === undefined ? null : chapter.title,
			nearby,
		})
	}
	return images
}
