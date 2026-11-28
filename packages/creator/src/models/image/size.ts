export type ImageProvider =
	| 'openai'
	| 'seedream-5.5'
	| 'seedream-4.5'
	| 'seedream-4.0'
	| 'seedream-unknown'
export type NativeMaxEdge = 1536 | 2048 | 2560 | 2816 | 3840

export function imageProvider(baseUrl: string, model: string): ImageProvider {
	if (
		!/(?:^|\.)(?:volces\.com|volcengine\.com)$/i.test(new URL(baseUrl).hostname)
	)
		return 'openai'
	if (/4[.-]5|5[.-]0.*lite/i.test(model)) return 'seedream-4.5'
	if (/4[.-]0/i.test(model)) return 'seedream-4.0'
	if (/5[.-]5|5[.-]0.*(?:pro|flash)/i.test(model)) return 'seedream-5.5'
	return 'seedream-unknown'
}

/**
 * Reference-image input limits per provider — the generation-side counterpart
 * of pi-ai's chat-model `inputLimits.images`. pi-ai catalogs carry image input
 * limits only for vision-input chat models; image-generation models are not
 * catalogued with generation-side reference caps, so the adaptation layer
 * (which already sniffs the provider for sizes) owns them next to the other
 * per-provider wire facts (docs/visuals.md §3.2):
 * - OpenAI `/edits` multipart: at most 16 reference images.
 * - Seedream 5.5 / 5.0 pro / 5.0 flash: at most 10.
 * - Seedream 5.0 lite / 4.5 / 4.0: at most 14.
 * Unknown endpoints are treated as the OpenAI images protocol, matching
 * `imageProvider`'s fallback.
 */
export function imageReferenceLimit(provider: ImageProvider): number {
	switch (provider) {
		case 'seedream-5.5':
			return 10
		case 'seedream-4.5':
		case 'seedream-4.0':
			return 14
		default:
			return 16
	}
}

export function imageSize(
	provider: ImageProvider,
	edge: NativeMaxEdge,
	portrait = false,
) {
	const ratio = portrait ? 2 / 3 : 9 / 16
	const min =
		provider === 'seedream-4.5' || provider === 'seedream-unknown'
			? 3686400
			: provider === 'openai'
				? 0
				: 921600
	const max =
		provider === 'seedream-5.5' || provider === 'seedream-unknown'
			? 4624220
			: provider === 'openai'
				? 3840 * 2160
				: 16777216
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
