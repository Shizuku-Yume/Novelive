import {
	type ImageProfile,
	imageProfiles,
	imageVariant,
} from '../../contract/image-profile'

export type ImageFamily = ImageProfile['family']
export type NativeMaxEdge = ImageProfile['edges'][number]

// Novelive generates 16:9 scenes and 2:3 portraits. The providers' tables
// differ even for nominally identical tiers; a portrait is not a rotated scene.
type Dimensions = readonly [number, number, number, number]
export type ImageCapabilities = {
	family: ImageFamily
	referenceLimit: number
	minPixels: number
	maxPixels: number
	native?: Dimensions | 'edge'
}

// Unrecognized names (including opaque Ark endpoint IDs) retain the previous
// protocol defaults. Seedream's intersection is only for these opaque IDs.
const capabilities: Record<ImageFamily, ImageCapabilities> = {
	openai: {
		family: 'openai',
		referenceLimit: 16,
		minPixels: 0,
		maxPixels: 3840 * 2160,
	},
	seedream: {
		family: 'seedream',
		referenceLimit: 10,
		minPixels: 3686400,
		maxPixels: 4624220,
	},
	gemini: {
		family: 'gemini',
		referenceLimit: 14,
		minPixels: 688 * 384,
		maxPixels: 8192 * 8192,
	},
}

// https://docs.byteplus.com/docs/en/modelark/image-generation-api.md
const seedream: Record<string, Dimensions> = {
	'1K': [1280, 720, 832, 1248],
	'2K': [2848, 1600, 1664, 2496],
	'3K': [4096, 2304, 2496, 3744],
	'4K': [5504, 3040, 3328, 4992],
}
const seedream55: Record<string, Dimensions> = {
	'1K': [1424, 800, 832, 1248],
	'1.5K': [2048, 1152, 1248, 1872],
	'2K': [2816, 1584, 1664, 2496],
}

// https://ai.google.dev/gemini-api/docs/image-generation
const banana: Record<string, Dimensions> = {
	'512px': [688, 384, 424, 632],
	'1K': [1376, 768, 848, 1264],
	'2K': [2752, 1536, 1696, 2528],
	'4K': [5504, 3072, 3392, 5056],
}
const banana3: Record<string, Dimensions> = {
	'1K': [1344, 756, 832, 1248],
	'2K': [2720, 1530, 1664, 2496],
	'4K': [5440, 3060, 3328, 4992],
	'8K': [10880, 6120, 6656, 9984],
}

export function imageCapabilities(family: ImageFamily): ImageCapabilities {
	return capabilities[family]
}

export function imageReferenceLimit(caps: ImageCapabilities): number {
	return caps.referenceLimit
}

export const defaultImageFamily: ImageFamily = 'openai'

export function resolveImageCapabilities(
	family: ImageFamily | undefined,
	model = '',
	resolution?: string,
): ImageCapabilities {
	const variant = imageVariant(model)
	if (!variant) return capabilities[family ?? defaultImageFamily]
	const profile: ImageProfile = imageProfiles[variant]
	// A relay can expose, e.g., Seedream through OpenAI multipart edits.
	// An explicit protocol controls the wire, not the model's native tiers.
	const wire = family ?? profile.family
	const tiers = profile.resolutions
	const tier = resolution && tiers.includes(resolution) ? resolution : tiers[0]
	switch (variant) {
		case 'gpt1':
			return {
				...capabilities.openai,
				family: wire,
				minPixels: 1024 * 1024,
				maxPixels: 1536 * 1024,
				native: [1536, 1024, 1024, 1536],
			}
		case 'gpt2':
			return {
				...capabilities.openai,
				family: wire,
				minPixels: 655360,
				native: 'edge',
			}
		case 'seed40':
		case 'seed45':
		case 'seed50Lite':
			return {
				family: wire,
				referenceLimit: 14,
				minPixels: variant === 'seed40' ? 1280 * 720 : 2560 * 1440,
				maxPixels: 4096 * 4096,
				native: seedream[tier],
			}
		case 'seed55':
			return {
				family: wire,
				referenceLimit: 10,
				minPixels: 1280 * 720,
				maxPixels: 2880 * 2880,
				native: seedream55[tier],
			}
		case 'banana':
			return {
				family: wire,
				referenceLimit: 3,
				minPixels: 1344 * 768,
				maxPixels: 1024 * 1024,
				native: [1344, 768, 832, 1248],
			}
		case 'banana2':
		case 'bananaPro':
			return {
				family: wire,
				referenceLimit: 14,
				minPixels: variant === 'banana2' ? 688 * 384 : 1024 * 1024,
				maxPixels: 5504 * 3072,
				native: banana[tier],
			}
		case 'banana3':
			return {
				...capabilities.gemini,
				family: wire,
				minPixels: 1344 * 756,
				native: banana3[tier],
			}
	}
}

export function imageSize(
	caps: ImageCapabilities,
	edge: NativeMaxEdge,
	portrait = false,
) {
	if (caps.native && caps.native !== 'edge') {
		const [width, height, portraitWidth, portraitHeight] = caps.native
		return portrait
			? { width: portraitWidth, height: portraitHeight }
			: { width, height }
	}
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
