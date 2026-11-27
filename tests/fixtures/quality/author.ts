import { rm } from 'node:fs/promises'
import { evaluateFixtures } from '../../../tools/quality/run'

// Local synthetic SSE only; never contacts a provider.
//
// The judge model receives the checklist, source paragraphs and draft script
// as JSON in the first user message and must answer through the
// `submit_quality` tool. The misaligned fixture is detectable from the draft
// alone: it leaks the hidden-map payoff, swaps the two paragraphs' events,
// recolors Mira's coat and stages simultaneous actions. This responder scores
// the recorded verdicts back (aligned 4s, misaligned 0s with every dimension
// failed) so the cassette stays deterministic across transport changes.
//
// Regenerate from the repository root:
//   NL_REPLAY=strict pnpm exec tsx tests/fixtures/quality/author.ts
const fetch: typeof globalThis.fetch = async (input, init) => {
	const body = await new Request(input, init).json()
	const messages = body.messages as {
		role: string
		content: string | { type: string; text?: string }[]
	}[]
	const flatten = (content: (typeof messages)[number]['content']) =>
		typeof content === 'string'
			? content
			: (content ?? [])
					.flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
					.join('')
	const text = messages.map((message) => flatten(message.content)).join('\n')
	const misaligned = text.includes('The hidden map inside')
	const score = { fidelity: 4, consistency: 4, foreshadowing: 4, staging: 4 }
	const failedChecks: string[] = []
	if (misaligned) {
		score.fidelity = 0
		score.consistency = 0
		score.foreshadowing = 0
		score.staging = 0
		failedChecks.push('fidelity', 'consistency', 'foreshadowing', 'staging')
	}
	const result = {
		score,
		reasons: misaligned
			? [
					'Fidelity: the scene tagged p0001 narrates the p0002 envelope return and vice versa; every event and speaker sits in the wrong cited paragraph.',
					'Consistency: the draft recolors Mira’s grey coat red and lets Oren assert the envelope contents he cannot know.',
					'Foreshadowing: Oren names the hidden-map payoff that the source only hints at through the blue thread.',
					'Staging: the final line places Mira at both ends of the room simultaneously, which a visual novel cannot depict.',
				]
			: [
					'Fidelity: each scene keeps its events and speakers inside the cited paragraph; the envelope swap order matches the source.',
					'Consistency: names, the sealed envelope and the grey coat agree with the bible.',
					'Foreshadowing: the blue thread stays implicit and unexplained.',
					'Staging: every action is depictable in sequence.',
				],
		failedChecks,
	}
	const toolCall = {
		index: 0,
		id: 'call_synthetic_quality',
		type: 'function',
		function: { name: 'submit_quality', arguments: JSON.stringify(result) },
	}
	const events = [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', tool_calls: [toolCall] },
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
		},
	]
	return new Response(
		`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

await rm(new URL('./cassette.jsonl', import.meta.url), { force: true })
const report = await evaluateFixtures('record', undefined, fetch)
console.log(JSON.stringify(report.summary))
if (report.summary.passed !== 1 || report.summary.failed !== 1)
	throw new Error('Synthetic judge did not reproduce the recorded verdicts')
