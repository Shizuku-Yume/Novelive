import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { isProjectRelativePath } from './containment'
import { DomainProjectError, isFsError } from './errors'
import type { DomainProject } from './project'

export const ATTACHMENTS_DIR = 'attachments'

const EXT_TO_MIME: Record<string, string> = {
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
	gif: 'image/gif',
	avif: 'image/avif',
	svg: 'image/svg+xml',
	txt: 'text/plain',
	json: 'application/json',
}

const MIME_TO_EXT: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'image/avif': 'avif',
	'image/svg+xml': 'svg',
	'text/plain': 'txt',
	'application/json': 'json',
}

export interface SaveAttachmentInput {
	data: Uint8Array
	filename?: string
	mimeType?: string
	signal?: AbortSignal
}

export interface SavedAttachment {
	attachmentId: string
	relativePath: string
	bytes: number
	mimeType: string
}

export function isAttachmentPath(relativePath: string): boolean {
	return (
		isProjectRelativePath(relativePath) &&
		relativePath.startsWith(`${ATTACHMENTS_DIR}/`) &&
		relativePath.length > ATTACHMENTS_DIR.length + 1
	)
}

function sanitizeExtension(
	filename: string | undefined,
	mimeType: string | undefined,
): string {
	if (filename !== undefined) {
		if (!filename || /[\\/:?\0]/.test(filename) || filename.includes('..')) {
			throw new DomainProjectError(
				'invalid_attachment',
				`Invalid attachment filename: ${filename}`,
				filename,
			)
		}
		const rawExt = extname(filename).slice(1).toLowerCase()
		if (/^[a-z0-9]{1,10}$/.test(rawExt)) {
			return rawExt
		}
	}
	if (mimeType) {
		const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase()
		if (normalizedMime && MIME_TO_EXT[normalizedMime]) {
			return MIME_TO_EXT[normalizedMime]
		}
	}
	return 'bin'
}

export async function saveAttachment(
	project: DomainProject,
	input: SaveAttachmentInput,
): Promise<SavedAttachment> {
	if (input.data.byteLength === 0) {
		throw new DomainProjectError(
			'invalid_attachment',
			'Attachment data must not be empty',
		)
	}
	const ext = sanitizeExtension(input.filename, input.mimeType)
	const attachmentId = randomUUID()
	const relativePath = `${ATTACHMENTS_DIR}/${attachmentId}.${ext}`
	const mimeType =
		input.mimeType?.split(';')[0]?.trim().toLowerCase() ||
		EXT_TO_MIME[ext] ||
		'application/octet-stream'

	await project.writeFile(relativePath, input.data, input.signal)
	return {
		attachmentId,
		relativePath,
		bytes: input.data.byteLength,
		mimeType,
	}
}

function assertAttachmentTarget(relativePath: string): void {
	if (!isProjectRelativePath(relativePath)) {
		throw new DomainProjectError(
			'path_escape',
			`Attachment path escapes project directory: ${relativePath}`,
			relativePath,
		)
	}
	if (!isAttachmentPath(relativePath)) {
		throw new DomainProjectError(
			'invalid_attachment',
			`Path is outside ${ATTACHMENTS_DIR}/: ${relativePath}`,
			relativePath,
		)
	}
}

export async function readAttachment(
	project: DomainProject,
	relativePath: string,
): Promise<Buffer> {
	assertAttachmentTarget(relativePath)
	return project.readFile(relativePath)
}

export async function deleteAttachment(
	project: DomainProject,
	relativePath: string,
): Promise<void> {
	assertAttachmentTarget(relativePath)
	await project.removeFile(relativePath)
}

export async function listAttachments(
	project: DomainProject,
): Promise<string[]> {
	let entries: string[]
	try {
		entries = await project.listDirectory(ATTACHMENTS_DIR)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return []
		throw error
	}
	return entries
		.filter((name) => !name.startsWith('.'))
		.map((name) => `${ATTACHMENTS_DIR}/${name}`)
		.sort()
}
