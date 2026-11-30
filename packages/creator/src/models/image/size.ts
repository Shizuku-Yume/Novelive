/**
 * Image-generation size and reference-input capabilities. These are explicit
 * per-family wire facts (docs/visuals.md §3.2), declared as data — never
 * derived at runtime from endpoint hostnames or model-name substrings. The
 * family itself is an explicit operator/preset declaration carried on the
 * image connection config (`family`); the tables below only map that declared
 * family to its capability values.
 */
export type ImageFamily = 'openai' | 'seedream'

export type NativeMaxEdge = 1536 | 2048 | 2560 | 2816 | 3840

export type ImageCapabilities = {
	/** Wire protocol family the connection speaks. */
	family: ImageFamily
	/** Maximum reference images accepted by one generation/edit request. */
	referenceLimit: number
	/** Minimum total pixels the endpoint accepts for a generation. */
	minPixels: number
	/** Maximum total pixels the endpoint accepts for a generation. */
	maxPixels: number
}

/**
 * Capability declarations per family:
 * - OpenAI `/edits` multipart: at most 16 reference images; no provider pixel
 *   floor; output bounded by the 4K output ceiling.
 * - Seedream generations: at most 10 reference images, a 921600-pixel floor
 *   and a 4624220-pixel ceiling.
 * Unknown generations are treated as the OpenAI images protocol, the explicit
 * default family.
 */
const capabilities: Record<ImageFamily, ImageCapabilities> = {
	openai: {
		family: 'openai',
		referenceLimit: 16,
		minPixels: 0,
		maxPixels: 3840 * 2160,
	},
	seedream: {
		family: 'seedream',
		// The intersected safe range accepted by every Seedream generation:
		// reference cap is the lowest across versions (5.5 admits 10, 4.x admit
		// 14 — 10 never overflows any of them), and the pixel bounds are the
		// highest floor and lowest ceiling so a sized image is legal for the
		// strictest endpoint. Version-specific wider bounds are not recoverable
		// without per-version declarations, which the wire family intentionally
		// does not carry.
		referenceLimit: 10,
		minPixels: 3686400,
		maxPixels: 4624220,
	},
}

export function imageCapabilities(family: ImageFamily): ImageCapabilities {
	return capabilities[family]
}

export function imageReferenceLimit(caps: ImageCapabilities): number {
	return caps.referenceLimit
}

/**
 * The declared default wire family for image connections that do not pin one.
 * This is the single place the OpenAI-images-protocol default lives; it is a
 * documented product default (unknown endpoints are treated as the OpenAI
 * images protocol), not a runtime guess. Resolution of a connection's
 * capabilities goes through {@link resolveImageCapabilities}.
 */
export const defaultImageFamily: ImageFamily = 'openai'

/**
 * Resolve capabilities for a connection from its explicitly declared `family`
 * field, falling back only to the documented {@link defaultImageFamily} when
 * the operator left the optional field unset. No hostname or model-name
 * inference happens here.
 */
export function resolveImageCapabilities(
	family: ImageFamily | undefined,
): ImageCapabilities {
	return capabilities[family ?? defaultImageFamily]
}

export function imageSize(
	caps: ImageCapabilities,
	edge: NativeMaxEdge,
	portrait = false,
) {
	const ratio = portrait ? 2 / 3 : 9 / 16
	const { minPixels: min, maxPixels: max } = caps
	let long = edge as number
	let short = Math.round((long * ratio) / 16) * 16
	if (long * short < min) {
		long = Math.ceil(Math.sqrt(min / ratio) / 16) * 16
		short = Math.ceil((long * ratio) / 16) * 16
	}
	if (long * short > max) {
		long = Math.floor(Math.sqrt(max / ratio) / 16) * 16
		short = Math.floor((long * ratio) / 16) * 16
	}
	return portrait
		? { width: short, height: long }
		: { width: long, height: short }
}
