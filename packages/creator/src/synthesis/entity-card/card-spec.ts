import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/index.js'
import type { CardAgentInput } from './agent-input.js'
import { cardOutputSchema, type EntityCardSubmission } from './card-schema.js'
import { verifyCard } from './verify.js'

const cardPrompt = loadPrompt('synthesis.entity-card')

export function renderCardContext(
	input: CardAgentInput,
	includeExcerpts: boolean,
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
	return [{ type: 'text' as const, text: lines.join('\n\n') }]
}

export function cardSpec(): Omit<
	AgentSpec<CardAgentInput, EntityCardSubmission>,
	'scope' | 'tools'
> {
	return {
		prompt: cardPrompt.ref,
		role: 'main',
		cache: 'long',
		finishTool: {
			name: 'submit_entity_card',
			description:
				'Submit the entity reference card (or part of it). Accepted items accumulate across submissions; rejected items come back with reasons and may be resubmitted corrected.',
		},
		system: (input) => [
			{ title: 'role', body: cardPrompt.render({ language: input.language }) },
		],
		context: (input) => renderCardContext(input, true),
		fallbackContext: (input) => renderCardContext(input, false),
		task: (input) =>
			`Investigate the source text for ${input.entity.name} with the tools, then submit the reference card through the submit_entity_card tool.`,
		output: cardOutputSchema,
		verify: (output, input) => verifyCard(output, input),
		budget: { turns: 8, softAt: 5 },
		onExhausted: 'finalize',
	}
}
