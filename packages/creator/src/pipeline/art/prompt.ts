/**
 * Deterministic painter prompt compiler (spec §4.6).
 *
 * The image-model prompt is compiled here, never written by a model. A painter
 * LLM fills only the structured slots `{ subject, pose, lighting, mood }`
 * (plus `camera` where framing is not fixed and `expressionCue` for
 * expression variants) through the kernel `runStructured` spec built by
 * {@link painterSlotSpec}; everything else — reference declarations, style
 * description, kind sentence, appearance and colour locks, framing and the
 * fixed finish sentence — is composed deterministically from the
 * {@link Drawing}.
 *
 * Appearance and colour locks come from the character's bible entry
 * (`appearance.description` / `anchorFeatures` / `keyColors`; characters
 * without a structured visual card fall back to the bible `identity` text —
 * the existing free-text character description field). They are copied
 * verbatim — the painter model never paraphrases them.
 *
 * Interface for the paint loop and for failure-type retries (slice C):
 *
 * - {@link painterSlotSpec} builds the kernel `AgentSpec` whose
 *   `runStructured` call produces {@link PainterSlots}. Spread it, add the
 *   `scope`, and call `runStructured(spec, input, ctx)`; the input is built
 *   with {@link painterSlotInput}.
 * - {@link compileImagePrompt} renders the final image-model prompt from a
 *   `Drawing` plus the slots. `adjustment` carries the failure-type-specific
 *   retry delta decided by the caller:
 *     - `reslot`     — description failures: the caller re-ran the slots spec
 *                      with the reviewer feedback; `note` is appended so the
 *                      image model sees what to fix.
 *     - `reseed`     — artifacts failures: compile unchanged; the caller only
 *                      re-rolls the generation (same prompt, new attempt).
 *     - `style`      — style failures: the caller has already swapped or
 *                      reweighted `drawing.references`; `note` is appended.
 *     - `identity`   — identity/anchors failures: the caller has already
 *                      strengthened or swapped identity references on the
 *                      `Drawing`; `note` is appended.
 *     - `moderation` — content-policy refusal: the fixed non-graphic hint is
 *                      appended (the model never invents its own).
 *     - `technical`  — technical-check failure: the checker's issue string is
 *                      appended verbatim as `note`.
 * - {@link compileSlots} flattens slots into the content prose the compiler
 *   embeds; exported for the audit prompt, which needs the same text the
 *   image model saw.
 * - {@link expressionPreservation} is the expression-variant preservation
 *   context shared by the image prompt, the painter brief and the audit.
 *
 * The audit prompt embeds the same compiled text the image model saw; pass
 * `firstReference = 2` when the candidate image itself occupies Image 1.
 */
import { obj, opt, str } from '@earendil-works/pi-schema'
import type { Character } from '@novelive/format/model'
import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import type { ArtJob } from './plan'

// Cleanliness and texture suppression only: line weight, coloring, shading
// and highlights come from the style references and the style description.
export const finish =
	'Finish this as a final, fully cleaned-up illustration: inked line art with no sketch lines, stray hairs or broken strokes. Put fine detail only on the face, eyes, hair ornaments and the main object of the scene; keep clothing folds, background and secondary areas simpler, with fewer lines. Every outline is one clean stroke, not several sketchy ones; hair strands end in clean tapered points; lines never break or wobble. Suppress micro-texture and micro-contrast: no scale-like or layered fragment patterns on clothing, hair or large surfaces, except that the hair highlights, eyes, gradients, brushwork and stroke texture of Image 1 stay exactly as in Image 1.'

// Sprite edge clearance. Part of every sprite's framing; a sprite the
// technical check rejects for touching the top or a side edge gets the same
// requirement again as its retry note.
export const spriteMargins =
	'Leave clear empty space above the head and on both sides of the character: the top of the head, every loose hair strand, ahoge, ponytail, twin tail and hair ornament, the shoulders, elbows and hands stay inside the canvas and never touch the top, left or right edge.'

// Sprites and expression variants sit on arbitrary backgrounds, so their
// light must not carry a direction or a cast: one fixed sentence replaces
// whatever the painter wrote in the lighting slot.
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
	kind: ArtJob['kind'] | 'main-visual'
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

/**
 * Structured slots the painter model fills — the only free composition the
 * LLM contributes. Everything is visible-content prose in the work language;
 * style, medium and quality wording are owned by the compiler. Framing is
 * code-owned for character sprites and expression edits: `camera` and `lighting`
 * stay in the wire schema because pi-schema cannot key optionality on input,
 * but the compiler drops them there (lighting is replaced by the fixed
 * {@link spriteLighting} sentence).
 */
export type PainterSlots = {
	subject: string
	pose: string
	camera: string
	lighting: string
	mood: string
	/** Expression variants only: brow/eye/mouth movements for the edit. */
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

/**
 * Flatten the structured slots into the content prose embedded in the image
 * prompt. Statement order is fixed (subject → pose → camera → lighting →
 * mood) so the prompt is deterministic for identical slots. Character sprites
 * and expression edits have fixed compiler-owned framing, so their camera
 * slot never reaches the prompt; their lighting slot is dropped there too,
 * because sprite lighting is compiler-fixed ({@link spriteLighting}).
 */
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
	return compose(drawing, content, feedback, firstReference, slots)
}

function compose(
	drawing: Drawing,
	content: string,
	feedback: string,
	firstReference: number,
	slots?: PainterSlots,
) {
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

/**
 * Appearance lock for one character, copied verbatim from the bible. The
 * structured visual card (`appearance` with anchors) wins; characters without
 * one fall back to the bible identity text — the existing free-text
 * character description field. The painter never paraphrases either, and the
 * costume itself is already part of the job brief, never duplicated here.
 * New visual cards put non-anchor visual context in `description` and the
 * compiler appends the anchors once. Bibles written before that split used
 * the joined anchors themselves as `description`; recognize that shape, in
 * either sentence separator, and drop it rather than falling back to unrelated
 * identity prose, so those anchors still reach the prompt once.
 */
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

/**
 * Colour lock for one character from the bible `keyColors` — the only source
 * of hair/eye/clothing colours in the image prompt.
 */
export function colorLock(character: Character): string {
	const color = character.appearance?.keyColors
	if (!color) return ''
	return [color.hair, color.eyes, color.clothing].filter(Boolean).join(', ')
}

// ---------------------------------------------------------------------------
// Painter slots spec (kernel runStructured)
// ---------------------------------------------------------------------------

export type PainterInput = {
	/** Asset kind sentence context: character/location/cg/variant/expression/main-visual. */
	kind: string
	/** The compiled brief: job description + fallback, exactly what the asset needs to show. */
	brief: string
	/** Expression-variant preservation context, when the job is an expression edit. */
	preservation?: string
	/** Reviewer/technical feedback the slots must answer to, if this is a retry. */
	feedback?: string
	/** Non-graphic adaptation guidance when the work is desensitized. */
	moderationGuidance?: string
	/** Character sprites and expression edits have compiler-owned framing. */
	fixedFraming: boolean
	/** Expression variants always fill `expressionCue`. */
	expression: boolean
}

export const painterPrompt = loadPrompt('art.painter')

/**
 * Build the input object for {@link painterSlotSpec} from what the paint loop
 * already knows. Pure data — it goes into the journal input hash.
 */
export function painterSlotInput(
	drawing: Drawing,
	brief: string,
	options: {
		feedback?: string
		moderationGuidance?: string
	} = {},
): PainterInput {
	return {
		kind: drawing.kind,
		brief,
		...(drawing.kind === 'expression'
			? { preservation: expressionPreservation(drawing) }
			: {}),
		...(options.feedback ? { feedback: options.feedback } : {}),
		...(options.moderationGuidance
			? { moderationGuidance: options.moderationGuidance }
			: {}),
		fixedFraming: drawing.kind === 'character' || drawing.kind === 'expression',
		expression: drawing.kind === 'expression',
	}
}

/**
 * Kernel spec producing {@link PainterSlots} through native tool calling.
 * Spread it and add `scope` before passing to `runStructured`:
 *
 * ```ts
 * const result = await runStructured(
 *   { ...painterSlotSpec(), scope: { workId, stage: 'draw', assetId, key: `painter:${assetId}:${attempt}` } },
 *   painterSlotInput(drawing, brief, { feedback }),
 *   ctx,
 * )
 * ```
 *
 * `expressionCue` stays optional in the schema (pi-schema cannot key
 * optionality on input); the prompt asset instructs the model to always fill
 * it for expression edits, and the compiler falls back to the saved
 * expression description when it is absent.
 */
export function painterSlotSpec(): Omit<
	AgentSpec<PainterInput, PainterSlots>,
	'scope'
> {
	return {
		prompt: painterPrompt.ref,
		role: painterPrompt.role ?? 'main',
		finishTool: {
			name: 'submit_image_slots',
			description:
				'Submit the visible-content slots for this image. Nothing outside the slots reaches the image model.',
		},
		system: (input) => [
			{ title: 'role', body: painterPrompt.render({ kind: input.kind }) },
			...(input.moderationGuidance
				? [{ title: 'red-lines', body: input.moderationGuidance }]
				: []),
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Image brief (${input.kind}): ${input.brief}`,
					input.fixedFraming
						? 'Framing and lighting are fixed by the compiler for this asset: head-to-above-knees framing for character sprites, or the exact base canvas for expression edits; sprite lighting is a fixed even, neutral sentence. Do not compose or restate framing in any slot, and write `fixed` in the lighting slot.'
						: undefined,
					input.preservation
						? `Character preservation context (not part of the expression cue): ${input.preservation}.`
						: undefined,
					input.feedback
						? `Retry feedback to answer: ${input.feedback}`
						: undefined,
				]
					.filter(Boolean)
					.join('\n'),
			},
		],
		task: (input) =>
			input.expression
				? 'Fill the image slots and the expression cue, then submit them through the submit_image_slots tool.'
				: 'Fill the image slots and submit them through the submit_image_slots tool.',
		tools: [],
		output: painterSlotsSchema,
		verifierVersion: '1',
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'escalate',
	}
}

// Schema for the finish tool parameters. `expressionCue` stays optional at
// the schema level because pi-schema objects cannot key optionality on input;
// the compiler treats a missing cue on expression jobs as absent content and
// the prompt asset instructs the model to always fill it for expressions.
const painterSlotsSchema = obj({
	subject: str({ minLength: 1 }),
	pose: str({ minLength: 1 }),
	camera: str({ minLength: 1 }),
	lighting: str({ minLength: 1 }),
	mood: str({ minLength: 1 }),
	expressionCue: opt(str({ minLength: 1 })),
})
