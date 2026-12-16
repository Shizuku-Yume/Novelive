export const imageEdges = [1536, 2048, 2560, 2816, 3840] as const

export type ImageProfile = {
	family: 'openai' | 'seedream' | 'gemini'
	resolutions: readonly string[]
	edges: readonly (typeof imageEdges)[number][]
}

const standard = ['1K', '2K', '4K']
export const imageProfiles = {
	gpt1: { family: 'openai', resolutions: [], edges: [] },
	gpt2: {
		family: 'openai',
		resolutions: [],
		edges: imageEdges,
	},
	seed40: { family: 'seedream', resolutions: ['2K', '1K', '4K'], edges: [] },
	seed45: { family: 'seedream', resolutions: ['2K', '4K'], edges: [] },
	seed50Lite: {
		family: 'seedream',
		resolutions: ['2K', '3K', '4K'],
		edges: [],
	},
	seed55: { family: 'seedream', resolutions: ['2K', '1K', '1.5K'], edges: [] },
	banana: { family: 'gemini', resolutions: [], edges: [] },
	banana2: {
		family: 'gemini',
		resolutions: ['1K', '512px', '2K', '4K'],
		edges: [],
	},
	bananaPro: { family: 'gemini', resolutions: standard, edges: [] },
	banana3: { family: 'gemini', resolutions: [...standard, '8K'], edges: [] },
} satisfies Record<string, ImageProfile>

// Match the complete model ID after a provider prefix. Vision-capable chat
// models such as gemini-3-pro are not image generators.
export function imageVariant(name: string) {
	const id = name
		.trim()
		.toLowerCase()
		.replace(/[\s_]+/g, '-')
		.replace(/-(?:\d{6}|\d{4}-?\d{2}-?\d{2}|latest)$/, '')
		.replace(/-preview$/, '')
	if (/(?:^|[/:.-])gpt-image-1(?:[.-]5|-mini)?$/.test(id)) return 'gpt1'
	if (/(?:^|[/:.-])gpt-image-2(?:[.-]\d+)?(?:-sunburst|-flare)?$/.test(id))
		return 'gpt2'
	if (/(?:^|[/:.-])seedream-?4(?:[.-]0)?$/.test(id)) return 'seed40'
	if (/(?:^|[/:.-])seedream-?4[.-]5$/.test(id)) return 'seed45'
	if (/(?:^|[/:.-])seedream-?5(?:[.-]0)?-lite$/.test(id)) return 'seed50Lite'
	if (/(?:^|[/:.-])seedream-?5(?:[.-]5|(?:[.-]0)?-(?:pro|flash))$/.test(id))
		return 'seed55'
	if (
		/(?:^|[/:.-])(?:gemini-2[.-]5-flash-image|gemini-3[.-]1-flash-lite-image|nano-?banana(?:-?1|-?2-lite)?)$/.test(
			id,
		)
	)
		return 'banana'
	if (/(?:^|[/:.-])(?:gemini-3[.-]1-flash-image|nano-?banana-?2)$/.test(id))
		return 'banana2'
	if (
		/(?:^|[/:.-])(?:gemini-3-pro-image|nano-?banana-?(?:pro|2[.-]1))$/.test(id)
	)
		return 'bananaPro'
	if (/(?:^|[/:.-])nano-?banana-?3$/.test(id)) return 'banana3'
}

export function imageProfile(name: string): ImageProfile | undefined {
	const variant = imageVariant(name)
	return variant && imageProfiles[variant]
}
