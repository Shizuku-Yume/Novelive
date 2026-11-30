import type { ArtBible } from './plan'
import type { Drawing } from './prompt'

export const baseKeep = ['脸型', '发型', '瞳色', '服装', '姿势', '取景', '画风']

export function hasTextOnlyCharacterStyle(drawing: Drawing) {
	return (
		drawing.kind === 'character' &&
		!drawing.references.some(({ role }) => role === 'identity')
	)
}

export function generationReferenceFilter(drawing: Drawing) {
	const useStyle = !hasTextOnlyCharacterStyle(drawing)
	return ({ role }: Drawing['references'][number]) =>
		useStyle || role !== 'style'
}

export function characterBriefFallback(
	character: Drawing['characters'][number] | undefined,
	costumeDescription: string | undefined,
) {
	if (
		!character ||
		!('description' in character) ||
		typeof character.description !== 'string'
	)
		return
	const { appearance } = character
	if (
		![
			costumeDescription,
			appearance?.description,
			...(appearance?.anchorFeatures ?? []),
			appearance?.keyColors?.hair,
			appearance?.keyColors?.eyes,
			appearance?.keyColors?.clothing,
		].some((value) => value?.trim())
	)
		return character.description
}

export function characterDesignReference(
	character: ArtBible['characters'][number],
): Drawing['references'][number] | undefined {
	const reference = character.references?.[0]
	if (reference)
		return {
			role: 'identity',
			path: reference.path,
			label: `${character.id} character design reference`,
		}
}
