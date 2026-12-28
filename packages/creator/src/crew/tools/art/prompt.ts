import type { Character } from '@novelive/format/model'
import { getCostumeFacing } from '../../../domain/bible'
import type { AssetRecord } from '../../../domain/project'
import type { ArtPromptInput } from './types'

const ART_FINISH_SENTENCE =
	'Finish this as a final, fully cleaned-up illustration: inked line art with no sketch lines, stray hairs or broken strokes. Put fine detail only on the face, eyes, hair ornaments and the main object of the scene; keep clothing folds, background and secondary areas simpler, with fewer lines. Every outline is one clean stroke, not several sketchy ones; hair strands end in clean tapered points; lines never break or wobble. Suppress micro-texture and micro-contrast: no scale-like or layered fragment patterns on clothing, hair or large surfaces, except that the hair highlights, eyes, gradients, brushwork and stroke texture of Image 1 stay exactly as in Image 1.'

const ART_SPRITE_MARGINS =
	'Leave clear empty space above the head and on both sides of the character: the top of the head, every loose hair strand, ahoge, ponytail, twin tail and hair ornament, the shoulders, elbows and hands stay inside the canvas and never touch the top, left or right edge.'

const ART_SPRITE_LIGHTING =
	'Light the character with even, neutral light from the front, with no strong directional shadows or colored cast, so the sprite sits naturally on any background.'

const KIND_DESCRIPTIONS: Record<ArtPromptInput['kind'], string> = {
	character: 'Draw a costume base sprite.',
	expression: '',
	location:
		'Draw a location base background: the place itself, unoccupied, as a stage for characters added later.',
	cg: 'Draw a full scene illustration.',
	variant: 'Edit only the specified conditions in the base background.',
	'main-visual':
		'Draw a landscape main visual that establishes the work’s art style.',
}
const NEGATIVE_CLAUSE_RE =
	/(?:不要|避免|禁止|切勿|不能|不得|严禁|不可)[^。；，,.!！?\n]*/g

const ENGLISH_NEGATIVE_CLAUSE_RE =
	/\b(?:no|without|avoid|never|do not|don't)\s+[^.;,\n]*/gi

const NEGATIVE_HEADER_SEGMENT_RE =
	/(?:negative\s*prompt\s*[:：]|负面提示词\s*[:：]|反向提示词\s*[:：]|--no\s+)[^\n。；;.!！?？]*(?:[。；;.!！?？]|$)/gi

export function stripNegativePhrasingDetailed(text: string): {
	text: string
	removed: string[]
} {
	const removed: string[] = []
	const collect = (match: string) => {
		const fragment = match.trim()
		if (fragment) removed.push(fragment)
		return ''
	}
	const stripped = text
		.replace(NEGATIVE_HEADER_SEGMENT_RE, collect)
		.replace(NEGATIVE_CLAUSE_RE, collect)
		.replace(ENGLISH_NEGATIVE_CLAUSE_RE, collect)
		.replace(/\s{2,}/g, ' ')
		.trim()
	return { text: stripped, removed }
}

function stripNegativePhrasing(text: string): string {
	return stripNegativePhrasingDetailed(text).text
}

export function buildPortraitNote(
	character: Character,
	asset: AssetRecord | undefined,
	contentId = asset?.currentContent?.contentId,
) {
	if (
		asset?.kind !== 'character' ||
		asset.status !== 'drawn' ||
		!contentId ||
		asset.currentContent?.contentId !== contentId
	)
		return
	const facing = getCostumeFacing(character, asset.assetId, contentId)
	if (!facing) return
	const direction = {
		left: '朝画面左侧',
		front: '面向观众',
		right: '朝画面右侧',
		unknown: '',
	}[facing.direction]
	const details = [
		direction,
		facing.asymmetric === true && '有左右不对称的细节，保持在原来一侧',
		facing.asymmetric === false && '未见左右不对称的细节',
	].filter(Boolean)
	if (details.length)
		return `现用立绘「${asset.assetId}」：${details.join('；')}。`
}

export function buildAppearanceLock(character: Character): string {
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

export function buildColorLock(
	character: Character,
	/** 有单独的造型时，衣服颜色听造型的。 */
	withClothing = true,
): string {
	const color = character.appearance?.keyColors
	if (!color) {
		return ''
	}
	return [color.hair, color.eyes, ...(withClothing ? [color.clothing] : [])]
		.filter((value) => value && !/未明确|未知|不明|未提及/.test(value))
		.join(', ')
}

export function compileArtPrompt(input: ArtPromptInput): string {
	const firstReference = input.firstReference ?? 1
	const characters = input.characters ?? []
	const keep = input.keep ?? []
	const outfit = input.outfit?.trim()
	const spriteLight = input.kind === 'character' || input.kind === 'expression'
	const slotParts = [
		stripNegativePhrasing(input.slots.subject),
		stripNegativePhrasing(input.slots.pose),
		...(!spriteLight && input.slots.camera
			? [stripNegativePhrasing(input.slots.camera)]
			: []),
		...(!spriteLight && input.slots.lighting
			? [stripNegativePhrasing(input.slots.lighting)]
			: []),
		stripNegativePhrasing(input.slots.mood),
	].filter(Boolean)
	const content = slotParts.join(' ')
	const feedback = input.retryNote?.trim() ?? ''

	if (input.change) {
		const others = input.references.flatMap(({ role, label }, index) =>
			role === 'base'
				? []
				: [`Image ${index + firstReference} is the ${label}.`],
		)
		const base =
			input.references.findIndex(({ role }) => role === 'base') + firstReference
		return [
			`Edit Image ${base}. Change only this: ${input.change.trim()}`,
			input.portraitNote,
			input.continuity,
			...others,
			input.references.some(({ role }) => role === 'identity') &&
				'The design references only show how each person looks, for the change above; take nothing else from them.',
			feedback,
			`Everything else stays exactly as it is in Image ${base}: the same faces, hairstyles, clothing, accessories, pose, position, scale, framing, colors, shading and linework${spriteLight ? ', and the same transparent background' : ''}. Do not add or remove anything else.`,
		]
			.filter(Boolean)
			.join(' ')
	}

	if (input.poseVariant) {
		return [
			`Edit Image ${firstReference} in place. Change only the requested gesture and gaze: ${content}`,
			input.portraitNote,
			input.continuity,
			stripNegativePhrasing(input.slots.expressionCue ?? ''),
			feedback,
			'Keep the exact transparent canvas, head position, scale, framing, identity, clothing, light and drawing style. Preserve the original expression unless specified. Replace the moving limbs and their held objects, leaving no duplicate hands or props at the old position. Keep the rest pixel-aligned.',
			ART_SPRITE_MARGINS,
			...keep,
		]
			.filter(Boolean)
			.join(' ')
	}

	if (input.kind === 'expression') {
		const cue =
			stripNegativePhrasing(input.slots.expressionCue ?? '') ||
			input.description
		const preservation = [outfit || input.characterDescriptionFallback, ...keep]
			.filter(Boolean)
			.join('；')
		return [
			`Edit only the brows, eyes and mouth of Image ${firstReference}. Expression cue: ${cue}`,
			input.portraitNote,
			input.continuity,
			content,
			ART_SPRITE_LIGHTING,
			feedback,
			`Use the base as the exact canvas, including the transparent background. Keep the pose, hair, silhouette, position and scale pixel-aligned outside the face. Preserve the base colors, shading and linework; do not restyle it.${preservation ? ` Preserve: ${preservation}.` : ''}`,
		]
			.filter(Boolean)
			.join(' ')
	}

	const styleIndices = input.references.flatMap(({ role }, index) =>
		role === 'style' ? [index + firstReference] : [],
	)
	const numbered =
		styleIndices.length === 1
			? `Image ${styleIndices[0]}`
			: `Images ${styleIndices[0]}–${styleIndices.at(-1)}`
	const identity = input.references.some(({ role }) => role === 'identity')
	const sceneLooks = input.kind === 'cg' && input.worn?.length
	const subjectRule = identity
		? input.kind === 'character'
			? 'Use the character description and identity reference for the subject, never the style reference. Compose a pose from the brief, not the style reference’s pose or silhouette.'
			: sceneLooks
				? 'Never take character designs or outfits from the people in the style references.'
				: 'Every named character keeps the face, hairstyle, colors and outfit of their own design reference; never take them from the people in the style references.'
		: `Do not copy the people in ${styleIndices.length === 1 ? 'it' : 'them'}: face, hairstyle, hair and eye color, outfit and accessories come only from the description below.`
	const declaration = styleIndices.length
		? `${numbered} ${styleIndices.length === 1 ? 'is a style reference' : 'are style references'} only. Match how ${styleIndices.length === 1 ? 'it is' : 'they are'} drawn: line quality, coloring and shading method, brushwork, level of detail, lighting and overall color treatment, including whether ${styleIndices.length === 1 ? 'it is' : 'they are'} in color or monochrome. ${subjectRule}`
		: ''
	const otherRefs = input.references.flatMap(({ role, label }, index) =>
		role === 'style'
			? []
			: [`Image ${index + firstReference} is the ${label}.`],
	)
	const appearance = characters.flatMap((character) => {
		const locked = buildAppearanceLock(character)
		return locked ? [`${character.name}: ${locked}`] : []
	})
	for (const { name, look } of input.worn ?? [])
		appearance.push(
			`In this scene ${name} wears: ${look}. Garments, headwear and accessories mentioned elsewhere that are not part of this look belong to another time and are absent here.`,
		)
	// 外貌里常混着别的时期的穿戴（成佛前的石猴也写着金箍），要说清听谁的。
	if (outfit && input.kind === 'character')
		appearance.push(
			`This drawing shows one specific look: ${outfit}. It decides everything worn; garments, headwear and accessories mentioned elsewhere that are not part of this look belong to another time and are absent here. Face, hair, fur and build stay as described.`,
		)
	else if (identity && appearance.length)
		appearance.push(
			sceneLooks
				? 'Keep each person’s face, hair, eye color and build from their own design reference. A scene outfit specified above overrides that person’s reference for clothing, headwear and accessories. For anyone without a scene outfit, keep what they wear in their own design reference.'
				: 'Clothing and accessories follow each design reference wherever these words differ.',
		)
	const colors =
		input.kind === 'character' || input.kind === 'cg'
			? characters.flatMap((character) => {
					const locked = buildColorLock(
						character,
						!outfit && !input.worn?.some((w) => w.name === character.name),
					)
					return locked
						? [
								`${character.name}: ${locked}. These colors come from the description, not from the style references; in a monochrome style, show them as tones.`,
							]
						: []
				})
			: []
	const framing =
		input.kind === 'character'
			? `${
					(characters[0]?.stature ?? 1) < 0.5
						? 'Center the whole body of this small character, from the top of the head to the feet or tail; nothing is cut by any edge.'
						: 'Center the character from the top of the head to above the knees, with the legs cut by the bottom edge above the knees.'
				} Follow explicit blocking, turns and gaze in the brief. Otherwise preserve the angle of the existing sprite or supplied composition. Only when neither specifies a view, use a front-facing or slight three-quarter view suitable for either side of the stage. Keep asymmetric details on their original side; never mirror the design. ${ART_SPRITE_MARGINS} Use a transparent background without a floor or shadow. Match semitransparent edges to adjacent clothing or skin.`
			: input.kind === 'variant'
				? `Keep everything else aligned to Image ${firstReference}: ${keep.join('；')}.`
				: `Keep the subject in the central 4:3 safe area of the 16:9 canvas; extend only the surroundings to the left and right. The scene fills the canvas to every edge like a film frame; page borders, corner flowers, emblems and lettering on reference pages belong to the print layout and stay out.${input.kind === 'location' ? ' Show an empty scene without people.' : ''}`
	const suffix = styleIndices.length
		? ART_FINISH_SENTENCE.replaceAll('Image 1', numbered)
		: ART_FINISH_SENTENCE.replace(' of Image 1', '').replace(
				' exactly as in Image 1',
				' consistent with the described style',
			)

	return [
		[
			declaration,
			...otherRefs,
			input.style,
			KIND_DESCRIPTIONS[input.kind],
			content,
			...(input.kind === 'character' ? [ART_SPRITE_LIGHTING] : []),
			feedback,
			characters.length ? undefined : input.characterDescriptionFallback,
			...appearance,
			input.portraitNote,
			input.continuity,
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
