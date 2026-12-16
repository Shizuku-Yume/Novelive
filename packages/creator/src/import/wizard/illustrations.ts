import type { ExtractedBook } from '../../contract/import'
import {
	extractBookIllustrations,
	ILLUSTRATION_PREVIEW_LIMIT,
} from '../../infra/import'
import type { Project } from '../../project'

export interface WizardIllustration {
	id: string
	volume: number
	chapter: number
	paragraph?: number
	position?: 'before' | 'after'
	/** PNG data URL thumbnail; only the first few illustrations carry one. */
	preview?: string
}

export interface StoredIllustration extends WizardIllustration {
	cachePath: string
}

export interface IllustrationImportFinding {
	note: string
}

export { ILLUSTRATION_PREVIEW_LIMIT }

export async function importIllustrations(
	project: Project,
	bytes: Uint8Array,
	book: ExtractedBook,
	offsets: {
		idStart?: number
		volumeOffset?: number
		chapterOffset?: number
		previewRemaining?: number
	} = {},
): Promise<{
	illustrations: StoredIllustration[]
	findings: IllustrationImportFinding[]
}> {
	const extracted = await extractBookIllustrations(bytes, book, offsets)
	const illustrations: StoredIllustration[] = []
	for (const { image, ...stored } of extracted.illustrations) {
		await project.writeFile(stored.cachePath, image)
		illustrations.push(stored)
	}
	return { illustrations, findings: extracted.findings }
}
