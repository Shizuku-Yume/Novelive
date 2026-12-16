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
