import sharp from 'sharp'

export type DomainAssetErrorCode =
	| 'invalid_image'
	| 'candidate_not_found'
	| 'candidate_closed'
	| 'candidate_stale'
	| 'asset_not_found'
	| 'file_missing'

export class DomainAssetError extends Error {
	readonly code: DomainAssetErrorCode
	readonly target?: string

	constructor(code: DomainAssetErrorCode, message: string, target?: string) {
		super(message)
		this.name = 'DomainAssetError'
		this.code = code
		this.target = target
	}
}

export interface WebpConversionResult {
	buffer: Buffer
	width: number
	height: number
	format: 'webp'
}

export function generatePlaceholderWebp(
	kind: 'character' | 'location' | 'cg',
): Promise<Buffer> {
	const portrait = kind === 'character'
	const width = portrait ? 1024 : 1920
	const height = portrait ? 1536 : 1080
	const inset = portrait ? 80 : 0
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
		<rect x="${inset}" y="${inset}" width="${width - 2 * inset}" height="${height - 2 * inset}" rx="${portrait ? 40 : 0}" fill="#5b5b5b"/>
		<g transform="translate(${width / 2} ${height / 2})" fill="none" stroke="#ddd" stroke-width="12" stroke-linecap="round" stroke-linejoin="round">
			<rect x="-96" y="-76" width="192" height="152" rx="18"/>
			<circle cx="40" cy="-32" r="14" fill="#ddd" stroke="none"/>
			<path d="M-96 42l52-52 86 86"/>
			<path d="M-106-96L106 96" stroke="#5b5b5b" stroke-width="34"/>
			<path d="M-106-96L106 96"/>
		</g>
	</svg>`
	return sharp(Buffer.from(svg)).webp({ quality: 90 }).toBuffer()
}

const MAX_INPUT_PIXELS = 64_000_000

export async function convertToStandardWebp(
	input: Uint8Array,
): Promise<WebpConversionResult> {
	if (input.byteLength === 0) {
		throw new DomainAssetError('invalid_image', 'Image input is empty')
	}
	const source = Buffer.from(input)
	try {
		const meta = await sharp(source, {
			limitInputPixels: MAX_INPUT_PIXELS,
		}).metadata()
		if (!meta.width || !meta.height || !meta.format) {
			throw new DomainAssetError(
				'invalid_image',
				'Image input is missing valid dimensions or format metadata',
			)
		}
		const { data, info } = await sharp(source, {
			limitInputPixels: MAX_INPUT_PIXELS,
		})
			.rotate()
			.webp({ quality: 90 })
			.toBuffer({ resolveWithObject: true })

		if (!info.width || !info.height) {
			throw new DomainAssetError(
				'invalid_image',
				'Converted WebP image has invalid dimensions',
			)
		}

		return {
			buffer: data,
			width: info.width,
			height: info.height,
			format: 'webp',
		}
	} catch (error) {
		if (error instanceof DomainAssetError) throw error
		const detail = error instanceof Error ? error.message : String(error)
		throw new DomainAssetError(
			'invalid_image',
			`Failed to decode or convert image to WebP: ${detail}`,
		)
	}
}
