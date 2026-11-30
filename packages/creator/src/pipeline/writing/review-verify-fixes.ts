import { arr, obj, oneOf, str } from '@earendil-works/pi-schema'
import type { AgentSpec } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'

/**
 * Verify-fixes spec (reviewer): after each revision round the reviewer
 * judges every open finding against the revised lines — `fixed`,
 * `not_fixed` or `regressed` — and the loop keeps only the findings that
 * were not cleared.
 */

const verificationOutputSchema = obj({
	results: arr(
		obj({
			issueId: str({ minLength: 1 }),
			status: oneOf(['fixed', 'not_fixed', 'regressed'] as const),
		}),
	),
})
export type VerdictValue = 'fixed' | 'not_fixed' | 'regressed'
export type VerificationOutput = {
	results: { issueId: string; status: VerdictValue }[]
}

export type VerifyInput = {
	language: string
	findings: readonly {
		id: string
		category: string
		severity: string
		problem: string
		suggestedFix?: string
		quote: string
		paragraphId: string
	}[]
	sceneText: string
	sourceText: string
}

const verifyFixesPrompt = loadPrompt('writing.verify-fixes')

export function verificationSpec(): Omit<
	AgentSpec<VerifyInput, VerificationOutput>,
	'scope'
> {
	return {
		prompt: verifyFixesPrompt.ref,
		role: 'main',
		finishTool: {
			name: 'verify_fixes',
			description:
				'Submit the per-finding verdicts of this revision round: fixed, not_fixed or regressed.',
		},
		system: (input) => [
			{
				title: 'role',
				body: verifyFixesPrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Findings under verification:\n${input.findings
						.map(
							(finding) =>
								`- ${finding.id} [${finding.category}/${finding.severity}]: ${finding.problem}` +
								(finding.suggestedFix
									? ` Suggested fix: ${finding.suggestedFix}`
									: '') +
								`\n  cited source (${finding.paragraphId}): “${finding.quote}”`,
						)
						.join('\n')}`,
					`Revised draft scene after the edit round (line ids as #xxxx suffixes; lines without an id are new):\n${input.sceneText}`,
					`Scene source paragraphs:\n${input.sourceText}`,
				].join('\n\n'),
			},
		],
		task: () =>
			'Judge each finding against the revised lines and submit the verdicts through the verify_fixes tool.',
		tools: [],
		output: verificationOutputSchema,
		verifierVersion: '1',
		verify: (output, input) => {
			const ids = new Set(input.findings.map(({ id }) => id))
			const seen = new Set<string>()
			const accepted: VerificationOutput['results'] = []
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			for (const [index, result] of output.results.entries()) {
				const pointer = `/results/${index}`
				if (!ids.has(result.issueId)) {
					rejected.push({
						item: result,
						pointer,
						reason: `unknown issue id ${result.issueId}; judge only the findings listed above`,
					})
					continue
				}
				if (seen.has(result.issueId)) {
					rejected.push({
						item: result,
						pointer,
						reason: `duplicate verdict for ${result.issueId}`,
					})
					continue
				}
				seen.add(result.issueId)
				accepted.push(result)
			}
			return { accepted: { results: accepted }, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'finalize',
	}
}
