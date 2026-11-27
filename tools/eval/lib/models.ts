/**
 * The eval model whitelist — the single source of truth for which models
 * any eval harness code may ever configure or call. Models outside this
 * list must never be invoked (cost/policy); `run.ts` validates every
 * configured model against `EVAL_MODEL_WHITELIST` at startup and refuses to
 * run otherwise, and `compare.ts` uses the same list for the judge.
 *
 * Slot assignment (spec §5 as amended by the maintainer 2026-11-27):
 *   main    = devin-swe-2-1       openai-responses   (relay root + /v1)
 *   writing = devin-swe-2-1       openai-completions (relay root + /v1)
 *   fast    = deepseek-v4.1-flash anthropic-messages (relay ROOT address)
 *   visual  = gemini-3.8-flash    openai-completions (relay root + /v1)
 *   image   = gpt-image-2.6-sunburst
 *   judge   = devin-swe-2-1       (compare.ts only)
 */

/** Every model id the eval harness is allowed to configure or call. */
export const EVAL_MODEL_WHITELIST = [
	'devin-swe-2-1',
	'deepseek-v4.1-flash',
	'gemini-3.8-flash',
	'gpt-image-2.6-sunburst',
] as const

export type EvalWhitelistedModel = (typeof EVAL_MODEL_WHITELIST)[number]

/** The fixed per-slot model assignment for eval runs (spec §5). */
export const EVAL_SLOT_MODELS = {
	main: 'devin-swe-2-1',
	writing: 'devin-swe-2-1',
	fast: 'deepseek-v4.1-flash',
	visual: 'gemini-3.8-flash',
	image: 'gpt-image-2.6-sunburst',
	judge: 'devin-swe-2-1',
} as const satisfies Record<string, EvalWhitelistedModel>

/**
 * Throws unless every given model id is whitelisted. Returns the input
 * unchanged for convenient chaining. This is the validation `run.ts` applies
 * to the full configured model set before any paid call can happen.
 */
export function requireWhitelistedModels(
	models: readonly string[],
	context: string,
): readonly string[] {
	const offending = models.filter(
		(model) => !(EVAL_MODEL_WHITELIST as readonly string[]).includes(model),
	)
	if (offending.length)
		throw new Error(
			`${context}: model(s) not on the eval whitelist: ${offending.join(', ')}. ` +
				`Allowed: ${EVAL_MODEL_WHITELIST.join(', ')}. Refusing to run.`,
		)
	return models
}
