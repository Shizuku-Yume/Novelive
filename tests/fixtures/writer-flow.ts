import { kernelRequest, kernelSse, kernelSseTurn } from './kernel-sse'

/**
 * Synthetic kernel-era writer/review responder shared by the production
 * tests. The two-step writer (spec §4.3) and the review loop (spec §4.4) are
 * tool-calling kernel runs; scripting them means answering each stage by the
 * finish tools the request declares:
 *
 * - `submit_plan` — chapter.plan; the script plans one scene covering the
 *   chapter's paragraphs (the caller passes the ranges).
 * - `submit_scene` — scene.write; the first turn checks the draft with
 *   check_nvs, the turn after submits it through the finish tool.
 * - `submit_review` / `submit_style_review` — clean verdicts, so no revision
 *   rounds follow unless the caller scripts issues.
 *
 * The script keys on the request shape alone, so journal-reused runs simply
 * never produce a request and the sequence stays correct.
 */

export type PlannedScene = {
	title: string
	from: string
	to: string
	nvs: string
	beats?: string[]
	targetLines?: number
}

export type WriterFlowScript = {
	/** Scenes of the chapter in writing order; `cast` the scene speakers. */
	scenes: PlannedScene[]
	cast?: string[]
	/** Extra behaviour for the scene.write turns beyond the default probe+submit. */
	onSceneTurn?: (context: {
		scene: PlannedScene
		toolResults: number
		text: string
	}) => Response | undefined
	/** Fidelity review issues per scene source range (default: clean). */
	reviewIssues?: Record<string, unknown[]>
	/** Style review issues per scene source range (default: clean). */
	styleIssues?: Record<string, unknown[]>
	/** Revision edits submitted when issues exist (default: empty — the loop stops). */
	revisionEdits?: unknown[]
	/** verify_fixes verdicts (default: every open finding fixed). */
	verifyResults?: { issueId: string; status: string }[]
	/** Ledger delta submitted at chapter close (default: empty delta). */
	ledger?: unknown
	/** Observe every request for assertions. */
	onRequest?: (context: {
		tools: string[]
		toolResults: number
		text: string
		model?: string
	}) => void
}

function rangeKey(text: string): string {
	// The fidelity lane prints `Scene source paragraphs` with [pNNNN] tags;
	// the first tag of the scene text identifies the lane's scene.
	const match = text.match(/\[p\d{4}\]/)
	return match ? match[0].slice(1, -1) : ''
}

/**
 * Build a fetch responder scripting the writer+review kernel flow. Requests
 * the script does not recognize throw, so a shape regression fails loudly
 * instead of hanging the test on a missing cassette row.
 */
export function writerFlow(script: WriterFlowScript): typeof globalThis.fetch {
	return async (input, init) => {
		const body = await new Request(input, init).json()
		const request = kernelRequest(body)
		script.onRequest?.({
			tools: request.tools,
			toolResults: request.toolResults,
			text: request.text,
			model: request.body.model,
		})
		const { tools, toolResults, text } = request

		if (tools.includes('submit_plan'))
			return kernelSse('submit_plan', {
				scenes: script.scenes.map((scene) => ({
					title: scene.title,
					from: scene.from,
					to: scene.to,
					cast: script.cast ?? [],
					beats: scene.beats ?? [`adapt ${scene.from}-${scene.to}`],
					targetLines: scene.targetLines ?? 2,
				})),
			})

		if (tools.includes('submit_scene')) {
			// The assignment range in the user message selects the scene.
			const scene =
				script.scenes.find((candidate) =>
					text.includes(`source range: ${candidate.from}-${candidate.to}`),
				) ?? script.scenes[0]
			const custom = script.onSceneTurn?.({
				scene,
				toolResults,
				text,
			})
			if (custom) return custom
			if (toolResults === 0)
				return kernelSseTurn('Drafting the scene.', [
					{ name: 'check_nvs', args: { nvs: scene.nvs } },
				])
			return kernelSseTurn('The draft compiles; submitting.', [
				{
					name: 'submit_scene',
					args: { nvs: scene.nvs, proposedMarks: [] },
				},
			])
		}

		if (tools.includes('submit_review')) {
			const key = rangeKey(text)
			const issues =
				script.reviewIssues?.[key] ??
				Object.values(script.reviewIssues ?? {})[0] ??
				[]
			return kernelSse('submit_review', { issues })
		}

		if (tools.includes('submit_style_review')) {
			const key = rangeKey(text)
			const issues =
				script.styleIssues?.[key] ??
				Object.values(script.styleIssues ?? {})[0] ??
				[]
			return kernelSse('submit_style_review', { issues })
		}

		if (tools.includes('submit_revision'))
			return kernelSse('submit_revision', {
				edits: script.revisionEdits ?? [],
			})

		if (tools.includes('verify_fixes'))
			return kernelSse('verify_fixes', {
				results: script.verifyResults ?? [],
			})

		if (tools.includes('submit_ledger'))
			return kernelSse(
				'submit_ledger',
				script.ledger ?? {
					facts: [],
					injuries: [],
					openThreads: [],
				},
			)

		throw new Error(
			`writerFlow: unscripted request (tools: ${tools.join(', ') || 'none'})`,
		)
	}
}
