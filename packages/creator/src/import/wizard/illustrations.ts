import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js'
import sharp from 'sharp'
import type { ExtractedBook } from '../../contract/import'
import type { Project } from '../../project'

export interface WizardIllustration {
	id: string
	volume: number
	chapter: number
	paragraph?: number
	/** PNG data URL thumbnail; only the first few illustrations carry one. */
	preview?: string
}

export interface StoredIllustration extends WizardIllustration {
	cachePath: string
}

export interface IllustrationImportFinding {
	note: string
}

/** Thumbnails are generated for at most this many illustrations (document
 * order); every illustration is still imported to the cache and selectable. */
export const ILLUSTRATION_PREVIEW_LIMIT = 40

export async function importIllustrations(
	project: Project,
	bytes: Uint8Array,
	book: ExtractedBook,
): Promise<{
	illustrations: StoredIllustration[]
	findings: IllustrationImportFinding[]
}> {
	if (book.format !== 'epub' && book.format !== 'docx')
		return { illustrations: [], findings: [] }
	const zip = new ZipReader(new Uint8ArrayReader(bytes))
	try {
		const entries = await zip.getEntries()
		const illustrations: StoredIllustration[] = []
		const findings: IllustrationImportFinding[] = []
		for (const [index, location] of book.illustrations.entries()) {
			const id = `illustration-${index + 1}`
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
				if (index < ILLUSTRATION_PREVIEW_LIMIT)
					preview = await sharp(image)
						.resize({
							width: 192,
							height: 192,
							fit: 'inside',
							withoutEnlargement: true,
						})
						.png()
						.toBuffer()
			} catch {
				// A corrupt or undecodable image used to vanish silently; it now
				// reaches the wizard as a finding instead of pretending the book
				// simply has fewer illustrations.
				fail('无法解码，未导入')
				continue
			}
			if (image.length > 16 * 1024 * 1024) {
				fail('转换后超过大小上限，未导入')
				continue
			}
			// An overlarge thumbnail never costs the illustration itself: the
			// image is imported either way, the preview simply stays absent.
			if (preview && preview.length > 256 * 1024) preview = undefined
			const cachePath = `source/imports/illustrations/${id}.png`
			await project.writeFile(cachePath, image)
			illustrations.push({
				id,
				volume: location.volume,
				chapter: location.chapter,
				...(location.paragraph === undefined
					? {}
					: { paragraph: location.paragraph }),
				cachePath,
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
