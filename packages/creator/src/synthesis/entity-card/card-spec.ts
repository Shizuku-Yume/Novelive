import type { ImageContent } from '@earendil-works/pi-ai'
import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/index.js'
import type { CardAgentInput } from './agent-input.js'
import { cardOutputSchema, type EntityCardSubmission } from './card-schema.js'
import { verifyCard } from './verify.js'

/**
 * Crop-specific instructions spliced into the prompt's `{{crops}}` slot only
 * when the run actually carries crop images; text-only cards never see them
 * (their prompt collapses to the pre-crop wording).
 */
const cropRules = `
<crop-rules>
The user message carries illustration crops of this character (a full-body crop and a
face close-up): reference art cut from the work's illustrations.
- Write the appearance card from the crops: hair colour and style, eyes, face, build,
  clothing and accessories follow what the images visibly show.
- Where the source text and the crops disagree about something visible, the crops win — they
  are the canon design the artists must match.
- Where the crops are silent (a detail the image never shows or does not settle), keep what
  the source text states. Never drop a text-stated visual fact just because the image does
  not repeat it.
- \`figure\` is still derived from the source text alone, never from the crops.
</crop-rules>`

const cardPrompt = loadPrompt('synthesis.entity-card')

/**
 * Loaded crop payloads captured outside the input — same pattern as the
 * illustration screening spec: the base64 payload is too heavy for the
 * input hash, so the closure carries the bytes while `crops` inside the
 * input pins their sha256 for journal reuse.
 */
export type CropPayloads = {
	fullBody?: { data: string; mimeType: 'image/png' }
	face?: { data: string; mimeType: 'image/png' }
}

export function renderCardContext(
	input: CardAgentInput,
	includeExcerpts: boolean,
	crops?: CropPayloads,
) {
	const seed = input.entity
	const lines = [
		`Entity: ${seed.name} (${seed.kind}, id ${seed.id})`,
		`Known surface forms: ${[seed.name, ...seed.aliases].join(' / ')}`,
		`Appears in chapters: ${seed.chapters.join(', ') || '(unknown)'}`,
	]
	if (input.existing)
		lines.push(
			`This entity already has a bible entry. Preserve its confirmed facts; your card refines and extends them. Current description: ${input.existing.description ?? '(none)'}`,
		)
	if (seed.descriptions.length)
		lines.push(
			`Chapter readers described it as:\n${seed.descriptions.map((entry) => `- (${entry.chapterId}) ${entry.text}`).join('\n')}`,
		)
	if (input.seedExcerpts.length)
		lines.push(
			includeExcerpts
				? `Key source passages (verbatim excerpts — cite their [chapterId paragraphId] and quote verbatim directly when they suffice):\n${input.seedExcerpts.map((entry) => `[${entry.chapterId} ${entry.paragraphId}] ${entry.text}`).join('\n')}`
				: `Key source passage locations (use read_source for the text):\n${input.seedExcerpts.map((entry) => `[${entry.chapterId} ${entry.paragraphId}]`).join('\n')}`,
		)
	lines.push(
		`Roster of entities you may reference in relations (use the exact id):`,
		input.roster.length
			? input.roster
					.map((entry) => `- ${entry.id} (${entry.kind}): ${entry.name}`)
					.join('\n')
			: '(no other entities)',
	)
	const content: ({ type: 'text'; text: string } | ImageContent)[] = [
		{ type: 'text' as const, text: lines.join('\n\n') },
	]
	// Crop images follow the text block, each introduced by a label naming
	// the character and the crop kind; their order is fixed (full body, then
	// face) so identical inputs produce byte-identical requests.
	if (crops?.fullBody)
		content.push(
			{
				type: 'text',
				text: `Illustration crop — full body of ${seed.name}:`,
			},
			{
				type: 'image',
				mimeType: crops.fullBody.mimeType,
				data: crops.fullBody.data,
			},
		)
	if (crops?.face)
		content.push(
			{ type: 'text', text: `Illustration crop — face of ${seed.name}:` },
			{
				type: 'image',
				mimeType: crops.face.mimeType,
				data: crops.face.data,
			},
		)
	return content
}

/**
 * The card spec is a factory when crops ride along: the kernel's context()
 * only sees the input, so the PNG payloads are captured by the closure while
 * `input.crops` pins their bytes (same contract as `screeningSpec` in
 * import/epub). Entities without crops get the plain text-only spec.
 */
export function cardSpec(
	crops?: CropPayloads,
): Omit<AgentSpec<CardAgentInput, EntityCardSubmission>, 'scope' | 'tools'> {
	const hasCrops = Boolean(crops?.fullBody || crops?.face)
	return {
		prompt: cardPrompt.ref,
		// Crop-bearing cards are authored by the vision model: the appearance
		// card is written from what the illustrations show. Text-only cards
		// keep the main role — nothing about their run changes.
		role: hasCrops ? 'visual' : 'main',
		cache: 'long',
		finishTool: {
			name: 'submit_entity_card',
			description:
				'Submit the entity reference card (or part of it). Accepted items accumulate across submissions; rejected items come back with reasons and may be resubmitted corrected.',
		},
		system: (input) => [
			{
				title: 'role',
				body: cardPrompt.render({
					language: input.language,
					crops: hasCrops ? cropRules : '',
				}),
			},
		],
		context: (input) => renderCardContext(input, true, crops),
		task: (input) =>
			hasCrops
				? `Investigate the source text for ${input.entity.name} with the tools, write the appearance card from the illustration crops, then submit the reference card through the submit_entity_card tool.`
				: `Investigate the source text for ${input.entity.name} with the tools, then submit the reference card through the submit_entity_card tool.`,
		output: cardOutputSchema,
		verify: (output, input) => verifyCard(output, input),
		verifierVersion: '2',
		budget: { turns: 8, softAt: 5 },
		onExhausted: 'finalize',
	}
}
