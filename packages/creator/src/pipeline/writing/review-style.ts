import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'

/**
 * Style review lane (runStructured on the kernel since window 02, now
 * line-anchored): prose-quality findings only — the lane never judges plot
 * or structure, and it is gated by the work's style-review switch.
 */

const styleOutputSchema = obj({
	issues: arr(
		obj({
			severity: oneOf(['major', 'minor'] as const),
			scriptRef: obj({ lineIds: arr(str()) }),
			problem: str({ minLength: 1 }),
			suggestedFix: opt(str()),
		}),
	),
})
export type StyleSubmission = {
	severity: 'major' | 'minor'
	scriptRef: { lineIds: string[] }
	problem: string
	suggestedFix?: string
}
export type StyleOutput = { issues: StyleSubmission[] }

export type StyleInput = {
	language: string
	sceneText: string
	lineIds: readonly string[]
}

const stylePrompt = loadPrompt('writing.review-style')

export function styleSpec(): Omit<AgentSpec<StyleInput, StyleOutput>, 'scope'> {
	return {
		prompt: stylePrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_style_review',
			description:
				'Submit the style review findings for this scene; use an empty issues array when the prose reads cleanly.',
		},
		system: (input) => [
			{
				title: 'role',
				body: stylePrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: `Scene script under review (line ids as #xxxx suffixes):\n${input.sceneText}`,
			},
		],
		task: () =>
			'Review the prose style of the scene and submit the findings through the submit_style_review tool.',
		tools: [],
		output: styleOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const lines = new Set(input.lineIds)
			const accepted: StyleSubmission[] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, issue] of output.issues.entries()) {
				const bad = issue.scriptRef.lineIds.filter((id) => !lines.has(id))
				if (bad.length) {
					rejected.push({
						item: issue,
						pointer: `/issues/${index}`,
						reason: `scriptRef.lineIds not in this scene: ${bad.join(', ')}; cite only #xxxx ids printed at the end of draft lines`,
					})
					continue
				}
				if (!issue.problem.trim()) {
					rejected.push({
						item: issue,
						pointer: `/issues/${index}`,
						reason: 'empty problem description',
					})
					continue
				}
				accepted.push(issue)
			}
			return { accepted: { issues: accepted }, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
	}
}
