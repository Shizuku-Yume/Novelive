import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'
import { matchQuote } from './quotes.js'
import { selectBible } from './review-bible-select.js'
import type { ReviewInput } from './review-contract.js'

/**
 * Fidelity review lane (runAgent): the reviewer investigates out-of-range
 * context through read-only tools and submits verified fidelity findings —
 * omissions, inventions, dialogue rewrites, speaker attribution, downgraded
 * inner monologue, sequence breaks, bible conflicts. Quotes are verified
 * against the cited source paragraph in the finish verifier.
 */

const reviewCategories = [
	'omission',
	'invention',
	'dialogue',
	'speaker',
	'inner',
	'sequence',
	'bible',
] as const
const severities = ['blocker', 'major', 'minor'] as const

const fidelityOutputSchema = obj({
	issues: arr(
		obj({
			category: oneOf(reviewCategories),
			severity: oneOf(severities),
			sourceRef: obj({ paragraphId: str(), quote: str() }),
			scriptRef: obj({ lineIds: arr(str()) }),
			problem: str({ minLength: 1 }),
			suggestedFix: opt(str()),
		}),
	),
})
export type FidelitySubmission = {
	category: (typeof reviewCategories)[number]
	severity: (typeof severities)[number]
	sourceRef: { paragraphId: string; quote: string }
	scriptRef: { lineIds: string[] }
	problem: string
	suggestedFix?: string
}
export type FidelityOutput = { issues: FidelitySubmission[] }

export type FidelityInput = {
	language: string
	sourceText: string
	sceneText: string
	paragraphIds: readonly string[]
	lineIds: readonly string[]
}

function fidelityTools(
	chapter: ReviewInput,
	inScene: ReadonlySet<string>,
): AgentTool<object, unknown>[] {
	const text = (body: string, isError = false) => ({
		content: [{ type: 'text' as const, text: body }],
		details: undefined,
		...(isError ? { isError: true } : {}),
	})
	const tools: AgentTool<object, unknown>[] = [
		{
			name: 'read_source',
			label: 'read_source',
			description:
				'Read an inclusive range of source paragraphs OUTSIDE the scene under review (the scene paragraphs are already in your context). Use this only to check context beyond the scene.',
			parameters: obj({ from: str(), to: str() }),
			execute: async (_id, args) => {
				const { from, to } = args as { from: string; to: string }
				const ids = chapter.paragraphs.map(({ id }) => id)
				const start = ids.indexOf(from)
				const end = ids.indexOf(to)
				if (start < 0 || end < start) {
					const nearby = ids.slice(
						Math.max(start - 1, 0),
						Math.max(start + 2, 3),
					)
					return text(
						`Invalid source range; paragraph ids of this chapter run ${ids[0]} to ${ids.at(-1)}; nearby: ${nearby.join(', ')}.`,
						true,
					)
				}
				const rows = chapter.paragraphs.slice(start, end + 1)
				if (rows.some(({ id }) => inScene.has(id)))
					return text(
						'The requested range overlaps the scene under review; those paragraphs are already in your context. Only request paragraphs outside the scene.',
						true,
					)
				return text(
					rows.map(({ id, text: body }) => `[${id}] ${body}`).join('\n\n'),
				)
			},
		},
		{
			name: 'find_term',
			label: 'find_term',
			description:
				'Look up the canonical written form of one original glossary term.',
			parameters: obj({ term: str() }),
			execute: async (_id, args) => {
				const { term } = args as { term: string }
				const value =
					chapter.terms && Object.hasOwn(chapter.terms, term)
						? chapter.terms[term]
						: null
				return text(
					value === null
						? `No glossary entry for ${term}.`
						: JSON.stringify({ term, written: value }),
					value === null,
				)
			},
		},
		{
			name: 'read_preview',
			label: 'read_preview',
			description: 'Read the chapter preview summary.',
			parameters: obj({}),
			execute: async () => text(chapter.preview ?? '(no chapter preview)'),
		},
		{
			name: 'read_bible',
			label: 'read_bible',
			description:
				'Read bible context. Select a Markdown section, an entry id, or an inclusive glossary range (section=glossary, from/to are term keys).',
			parameters: obj({
				section: opt(str()),
				entry: opt(str()),
				from: opt(str()),
				to: opt(str()),
			}),
			execute: async (_id, args) => {
				const value = selectBible(chapter, args as Record<string, unknown>)
				return text(
					value === undefined
						? 'Bible selector not found; use a section, entry, or glossary range.'
						: typeof value === 'string'
							? value || '(empty section)'
							: JSON.stringify(value),
					value === undefined,
				)
			},
		},
	]
	// Tools without backing data only confuse the model: drop them per chapter.
	return tools.filter((tool) => {
		if (tool.name === 'find_term')
			return Object.keys(chapter.terms ?? {}).length > 0
		if (tool.name === 'read_preview') return chapter.preview !== undefined
		if (tool.name === 'read_bible')
			return (
				chapter.bible !== undefined ||
				Object.keys(chapter.terms ?? {}).length > 0
			)
		return true
	})
}

const fidelityPrompt = loadPrompt('writing.review-fidelity')

export function fidelitySpec(
	chapter: ReviewInput,
	paragraphTexts: ReadonlyMap<string, string>,
	inScene: ReadonlySet<string>,
): Omit<AgentSpec<FidelityInput, FidelityOutput>, 'scope'> {
	return {
		prompt: fidelityPrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_review',
			description:
				'Submit every verified fidelity issue for this scene, or an empty issues array when the adaptation is faithful.',
		},
		system: (input) => [
			{
				title: 'role',
				body: fidelityPrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Scene source paragraphs (the full declared range of the scene):\n${input.sourceText}`,
					`Draft scene script under review (line ids as #xxxx suffixes):\n${input.sceneText}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Review the fidelity of the draft against its source and submit the verified issues through the submit_review tool.',
		tools: fidelityTools(chapter, inScene),
		output: fidelityOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const lines = new Set(input.lineIds)
			const accepted: FidelitySubmission[] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, issue] of output.issues.entries()) {
				const pointer = `/issues/${index}`
				if (!input.paragraphIds.includes(issue.sourceRef.paragraphId)) {
					rejected.push({
						item: issue,
						pointer,
						reason: `sourceRef.paragraphId ${issue.sourceRef.paragraphId} is not one of the scene source paragraphs (${input.paragraphIds.join(', ')}); cite the paragraph the evidence comes from`,
					})
					continue
				}
				if (!issue.problem.trim()) {
					rejected.push({
						item: issue,
						pointer,
						reason: 'empty problem description',
					})
					continue
				}
				const badLines = issue.scriptRef.lineIds.filter((id) => !lines.has(id))
				if (badLines.length) {
					rejected.push({
						item: issue,
						pointer,
						reason: `scriptRef.lineIds not in this scene: ${badLines.join(', ')}; cite only #xxxx ids printed at the end of draft lines (empty array for pure omissions)`,
					})
					continue
				}
				const text = paragraphTexts.get(issue.sourceRef.paragraphId) ?? ''
				if (!matchQuote(issue.sourceRef.quote, text).ok) {
					rejected.push({
						item: issue,
						pointer,
						reason: `quote not found in ${issue.sourceRef.paragraphId} (checked after NFKC/whitespace/quote-mark normalization plus fuzzy matching); copy a verbatim span of the source paragraph`,
					})
					continue
				}
				accepted.push(issue)
			}
			return { accepted: { issues: accepted }, rejected }
		},
		budget: { turns: 8, softAt: 5 },
		onExhausted: 'finalize',
	}
}
