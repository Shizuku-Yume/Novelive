import type { Character } from '@novelive/format/model'

export const finish =
	'Finish this as a final, fully cleaned-up illustration: inked line art with no sketch lines, stray hairs or broken strokes. Put fine detail only on the face, eyes, hair ornaments and the main object of the scene; keep clothing folds, background and secondary areas simpler, with fewer lines. Every outline is one clean stroke, not several sketchy ones; hair strands end in clean tapered points; lines never break or wobble. Suppress micro-texture and micro-contrast: no scale-like or layered fragment patterns on clothing, hair or large surfaces, except that the hair highlights, eyes, gradients, brushwork and stroke texture of Image 1 stay exactly as in Image 1.'

export const spriteMargins =
	'Leave clear empty space above the head and on both sides of the character: the top of the head, every loose hair strand, ahoge, ponytail, twin tail and hair ornament, the shoulders, elbows and hands stay inside the canvas and never touch the top, left or right edge.'

export const spriteLighting =
	'Light the character with even, neutral light from the front, with no strong directional shadows or colored cast, so the sprite sits naturally on any background.'

const descriptions = {
	character: 'Draw a costume base sprite.',
	location: 'Draw a location base background.',
	cg: 'Draw a full scene illustration.',
	variant: 'Edit only the specified conditions in the base background.',
	'main-visual':
		'Draw a landscape main visual that establishes the work’s art style.',
}

export type Drawing = {
	kind:
		| 'character'
		| 'expression'
		| 'location'
		| 'variant'
		| 'cg'
		| 'main-visual'
	description: string
	characterDescriptionFallback?: string
	style: string
	references: {
		path: string
		role: 'style' | 'base' | 'identity' | 'location'
		label: string
	}[]
	characters: readonly Character[]
	keep: readonly string[]
}

export type PainterSlots = {
	subject: string
	pose: string
	camera: string
	lighting: string
	mood: string
	expressionCue?: string
}

export type RetryAdjustment =
	| { kind: 'reslot'; note: string }
	| { kind: 'reseed' }
	| { kind: 'style'; note: string }
	| { kind: 'identity'; note: string }
	| { kind: 'moderation' }
	| { kind: 'technical'; note: string }

export const moderationHint = '上一次生成被内容审核拒绝，请收敛描写'

export function expressionPreservation(drawing: Drawing) {
	return [drawing.characterDescriptionFallback, ...drawing.keep]
		.filter(Boolean)
		.join('；')
}

export function compileSlots(
	slots: PainterSlots,
	includeCamera = true,
	includeLighting = true,
): string {
	return [
		slots.subject,
		slots.pose,
		...(includeCamera ? [slots.camera] : []),
		...(includeLighting ? [slots.lighting] : []),
		slots.mood,
	]
		.map((part) => part.trim())
		.filter(Boolean)
		.join(' ')
}

function adjustmentNote(adjustment: RetryAdjustment | undefined): string {
	if (!adjustment) return ''
	switch (adjustment.kind) {
		case 'moderation':
			return moderationHint
		case 'reseed':
			return ''
		default:
			return adjustment.note
	}
}

export function appearanceLock(character: Character): string {
	const { appearance } = character
	const anchorList = (appearance?.anchorFeatures ?? [])
		.map((feature) => feature.trim())
		.filter(Boolean)
	const anchors = anchorList.join('；')
	const legacyDescription = [anchorList.join('; '), anchorList.join(' ; ')]
	const description = appearance?.description?.trim() || ''
	const legacy = description !== '' && legacyDescription.includes(description)
	const base = legacy
		? ''
		: description || (appearance ? '' : character.identity?.trim() || '')
	return [base, anchors].filter(Boolean).join(' ')
}

export function colorLock(character: Character): string {
	const color = character.appearance?.keyColors
	if (!color) return ''
	return [color.hair, color.eyes, color.clothing].filter(Boolean).join(', ')
}

export function compileImagePrompt(
	drawing: Drawing,
	slots: PainterSlots,
	adjustment?: RetryAdjustment,
	firstReference = 1,
): string {
	const spriteLight =
		drawing.kind === 'character' || drawing.kind === 'expression'
	const content = compileSlots(slots, !spriteLight, !spriteLight)
	const feedback = adjustmentNote(adjustment)
	const { kind, style, references, characters, keep } = drawing
	if (kind === 'expression')
		return [
			`Edit only the brows, eyes and mouth of Image ${firstReference}. Expression cue: ${slots?.expressionCue?.trim() || drawing.description}`,
			content,
			spriteLighting,
			feedback,
			`Use the base as the exact canvas, including the transparent background. Keep the pose, hair, silhouette, position and scale pixel-aligned outside the face. Preserve the base colors, shading and linework; do not restyle it. Preserve: ${expressionPreservation(drawing)}.`,
		]
			.filter(Boolean)
			.join(' ')
	const styleIndices = references.flatMap(({ role }, index) =>
		role === 'style' ? [index + firstReference] : [],
	)
	const numbered =
		styleIndices.length === 1
			? `Image ${styleIndices[0]}`
			: `Images ${styleIndices[0]}–${styleIndices.at(-1)}`
	const subject =
		kind === 'character' && references.some(({ role }) => role === 'identity')
			? 'Use the character description and identity reference for the subject, never the style reference. Compose a pose from the brief, not the style reference’s pose or silhouette.'
			: `Do not copy the people in ${styleIndices.length === 1 ? 'it' : 'them'}: face, hairstyle, hair and eye color, outfit and accessories come only from the description below.`
	const declaration = styleIndices.length
		? `${numbered} ${styleIndices.length === 1 ? 'is a style reference' : 'are style references'} only. Match how ${styleIndices.length === 1 ? 'it is' : 'they are'} drawn: line quality, coloring and shading method, brushwork, level of detail, lighting and overall color treatment, including whether ${styleIndices.length === 1 ? 'it is' : 'they are'} in color or monochrome. ${subject}`
		: ''
	const other = references.flatMap(({ role, label }, index) =>
		role === 'style'
			? []
			: [`Image ${index + firstReference} is the ${label}.`],
	)
	const appearance = characters.flatMap((character) => {
		const locked = appearanceLock(character)
		return locked ? [`${character.name}: ${locked}`] : []
	})
	const colors =
		kind === 'character' || kind === 'cg'
			? characters.flatMap((character) => {
					const locked = colorLock(character)
					return locked
						? [
								`${character.name}: ${locked}. These colors come from the description, not from the style references; in a monochrome style, show them as tones.`,
							]
						: []
				})
			: []
	const framing =
		kind === 'character'
			? `Center the character from the top of the head to above the knees, with the legs cut by the bottom edge above the knees. ${spriteMargins} Use a transparent background without a floor or shadow. Match semitransparent edges to adjacent clothing or skin.`
			: kind === 'variant'
				? `Keep everything else aligned to Image ${firstReference}: ${keep.join('；')}.`
				: `Keep the subject in the central 4:3 safe area of the 16:9 canvas; extend only the surroundings to the left and right.${kind === 'location' ? ' Show an empty scene without people.' : ''}`
	const suffix = styleIndices.length
		? finish.replaceAll('Image 1', numbered)
		: finish
				.replace(' of Image 1', '')
				.replace(
					' exactly as in Image 1',
					' consistent with the described style',
				)
	return [
		[
			declaration,
			...other,
			style,
			descriptions[kind],
			content,
			...(kind === 'character' ? [spriteLighting] : []),
			feedback,
			drawing.characterDescriptionFallback,
			...appearance,
			framing,
		]
			.filter(Boolean)
			.join(' '),
		colors.join(' '),
		suffix,
	]
		.filter(Boolean)
		.join('\n')
}
