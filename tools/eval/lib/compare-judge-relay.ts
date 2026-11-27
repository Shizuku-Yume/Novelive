/**
 * Relay-backed judges for `pnpm eval compare`: primary devin-swe-2-1 and
 * secondary gemini-3.8-flash through the same relay/credentials mechanism
 * the rest of the eval harness uses. Both use the openai-completions
 * format, so the relay base URL gets `/v1` appended (per .env.local
 * documentation). Credentials are read-only process environment (loaded by
 * the CLI from .env.local); this module never writes or logs them.
 */

import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import {
	buildTextModel,
	createTextStream,
	type TextConnection,
	textResultError,
} from '../../../packages/creator/src/models/text'
import type {
	JudgeFn,
	JudgePrompt,
	JudgeRole,
	JudgeSubmission,
} from './compare-judge'
import { judgeSubmission, judgeSubmissionSchema } from './compare-judge'
import { EVAL_SLOT_MODELS, requireWhitelistedModels } from './models'

/** Judge model per role — validated against the eval whitelist at startup. */
export const JUDGE_ROLE_MODELS: Record<JudgeRole, string> = {
	primary: EVAL_SLOT_MODELS.judge,
	secondary: 'gemini-3.8-flash',
}

/**
 * Validates the judge model assignment against the eval whitelist. Runs at
 * module load so a misconfigured assignment fails before any paid call,
 * never after one.
 */
requireWhitelistedModels(Object.values(JUDGE_ROLE_MODELS), 'compare judge')

export const JUDGE_CONTEXT_WINDOW: Record<JudgeRole, number> = {
	primary: 256_000,
	secondary: 1_000_000,
}

/**
 * Judge connection over the relay. `baseUrl` must be the normalized relay
 * root (see loadRelayCredentials in lib/driver-env.ts, which strips
 * trailing slashes and any trailing /v1); openai-completions then appends
 * `/v1` by plain concatenation — never `new URL('/v1', base)`, which would
 * silently drop any path component instead of composing with it.
 */
export function judgeConnection(
	role: JudgeRole,
	baseUrl: string,
	apiKey: string,
): TextConnection {
	const model = JUDGE_ROLE_MODELS[role]
	requireWhitelistedModels([model], 'compare judge')
	const root = baseUrl.replace(/\/+$/, '')
	return {
		format: 'openai-completions',
		model,
		contextWindow: JUDGE_CONTEXT_WINDOW[role],
		baseUrl: `${root}/v1`,
		compat: 'auto',
		apiKey,
	}
}

const systemPrompt = `You are an impartial judge of visual-novel adaptations. You compare two adaptations of the same source chapter for a visual-novel production pipeline. Score each adaptation 0–10 on three dimensions and pick a winner per dimension (or tie):

- faithfulness (忠实度): the adaptation preserves the source's events, dialogue, speakers, and facts without invention or omission.
- readability (可读性): the adaptation reads well as visual-novel script lines — natural dialogue, clear narration, appropriate pacing.
- staging (演出): the adaptation is depictable on a visual-novel stage — actions and scene direction are actable, positioning and timing are sensible.

Judge only what you can evidence from the source text and the two adaptations. Do not reward length. Submit exactly one submit_judgment tool call; do not write any prose outside it.`

function userPrompt(prompt: JudgePrompt) {
	return JSON.stringify({
		source: prompt.source || '(source text unavailable)',
		adaptationA: prompt.positionA,
		adaptationB: prompt.positionB,
	})
}

/**
 * Creates one relay-backed judge function. `fetch` is the transport the
 * caller chooses (live fetch for real runs); retries come from pi-ai's
 * maxRetries through createTextStream defaults.
 */
export function createRelayJudge(
	connection: TextConnection,
	fetch?: typeof globalThis.fetch,
): JudgeFn {
	requireWhitelistedModels([connection.model], 'compare judge')
	const model = buildTextModel(connection)
	const stream = createTextStream({ fetch })
	return async (prompt: JudgePrompt): Promise<JudgeSubmission> => {
		const result = await stream(
			model,
			normalizeContext({
				systemPrompt,
				messages: [{ role: 'user', content: userPrompt(prompt), timestamp: 0 }],
				tools: [
					{
						name: 'submit_judgment',
						description:
							'Submit the per-dimension winners and 0–10 scores for adaptations A and B.',
						parameters: judgeSubmissionSchema,
					},
				],
			}),
			{ apiKey: connection.apiKey, cacheRetention: 'short' },
		).result()
		if (result.stopReason === 'error' || result.stopReason === 'aborted')
			throw textResultError(result, 'Judge model failed')
		if (result.stopReason === 'length')
			throw new Error('Judge model output was truncated')
		const calls = result.content.filter((part) => part.type === 'toolCall')
		const checked = judgeSubmission.validate(calls[0]?.arguments)
		if (
			calls.length !== 1 ||
			calls[0].name !== 'submit_judgment' ||
			!checked.ok
		)
			throw new Error('Judge returned no valid submit_judgment call')
		return checked.value
	}
}
