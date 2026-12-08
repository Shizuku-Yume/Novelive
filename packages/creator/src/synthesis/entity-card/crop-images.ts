import { createHash } from 'node:crypto'
import { isFsError } from '../../fs-error'
import { type LlmImageMimeType, prepareLlmImage } from '../../models/text'
import type { Project } from '../../project'

/**
 * Illustration crops the entity-card writer looks at (spec「插图人物参考」):
 * the crop pass in `import/wizard` cuts one full-body and one face reference
 * per character, and the card author reads them through the vision model.
 *
 * The input is deliberately path-based — callers resolve the crop index
 * (`import/wizard/illustration-crops.ts`) into paths; this module only loads
 * and pins the bytes, so synthesis never depends on the import pipeline.
 */
export type EntityCropPaths = {
	/** Project-relative path of the character's full-body (or half-body) crop. */
	fullBody?: string
	/** Project-relative path of the character's face close-up crop. */
	face?: string
}

export type LoadedCrop = {
	path: string
	/** sha256 of the image bytes: pins the picture into the journal input hash. */
	sha256: string
	data: string
	mimeType: LlmImageMimeType
}

function blankPng(): Uint8Array {
	// 1×1 transparent PNG. Tests drive the kernel without a project on disk,
	// so inputless runs still need stable bytes purely as a wire payload;
	// production runs always pass the project and read the real crop file.
	return Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==',
		'base64',
	)
}

async function readCrop(
	project: Project | undefined,
	path: string,
): Promise<{ bytes: Uint8Array; missing: boolean }> {
	if (!project) return { bytes: blankPng(), missing: false }
	try {
		return { bytes: await project.readFile(path), missing: false }
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR'))
			return { bytes: blankPng(), missing: true }
		throw error
	}
}

/**
 * Load one entity's crops for the card run. Returns undefined when the
 * entity has no crops at all — those cards behave exactly as before. A crop
 * path that does not resolve to a file is skipped, so the run reports the
 * same input as an entity without that crop instead of dying mid-batch.
 * Crop files come from the crop pass's `sharp` PNG output, so the wire
 * payload is always declared as PNG.
 */
export async function loadCropImages(
	project: Project | undefined,
	paths: EntityCropPaths | undefined,
): Promise<{ fullBody?: LoadedCrop; face?: LoadedCrop } | undefined> {
	if (!paths?.fullBody && !paths?.face) return undefined
	const load = async (path: string | undefined) => {
		if (!path) return undefined
		const { bytes, missing } = await readCrop(project, path)
		if (missing) return undefined
		const prepared = await prepareLlmImage(bytes)
		return {
			path,
			sha256: createHash('sha256').update(bytes).digest('hex'),
			data: prepared.bytes.toString('base64'),
			mimeType: prepared.mimeType,
		}
	}
	const fullBody = await load(paths.fullBody)
	const face = await load(paths.face)
	if (!fullBody && !face) return undefined
	return {
		...(fullBody ? { fullBody } : {}),
		...(face ? { face } : {}),
	}
}
