/**
 * Run budget enforcement for eval runs.
 *
 * The baseline pipeline only understands the `NL_RUN_TOKEN_CAP` /
 * `NL_RUN_IMAGE_CAP` environment variables (its spend guard reads them per
 * request inside the creator process). spec §0.4 requires budgets to become
 * an explicit `RunBudget` parameter once window 02 lands; this module is the
 * single entry point where that migration happens. `applyRunBudget` is a
 * real, complete function today — it validates the budget against the spec
 * §5 hard caps and sets the environment variables the baseline spend guard
 * consumes — and window 02 will extend the same function to thread the
 * budget object through the (by then) parameterised creator runtime instead,
 * without any call site changing.
 */

/** Hard limits from spec §5 — no eval run may exceed these. */
export const EVAL_HARD_TOKEN_CAP = 15_000_000
export const EVAL_HARD_IMAGE_CAP = 30

export type RunBudget = {
	/** Total token cap (input + output + cache) across the whole eval run. */
	tokenCap: number
	/** Total generated-image cap across the whole eval run. */
	imageCap: number
}

function validCap(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new Error(`${name} must be a positive integer, got ${value}`)
	return value
}

export function validateRunBudget(budget: RunBudget): RunBudget {
	const tokenCap = validCap(budget.tokenCap, '--token-cap')
	const imageCap = validCap(budget.imageCap, '--image-cap')
	if (tokenCap > EVAL_HARD_TOKEN_CAP)
		throw new Error(
			`--token-cap ${tokenCap} exceeds the spec §5 hard limit of ${EVAL_HARD_TOKEN_CAP} tokens per eval run.`,
		)
	if (imageCap > EVAL_HARD_IMAGE_CAP)
		throw new Error(
			`--image-cap ${imageCap} exceeds the spec §5 hard limit of ${EVAL_HARD_IMAGE_CAP} images per eval run.`,
		)
	return { tokenCap, imageCap }
}

/**
 * Puts a validated budget in force for the current (harness) process.
 *
 * Today the baseline creator reads the caps from its process environment at
 * request time, so this sets `NL_RUN_TOKEN_CAP` / `NL_RUN_IMAGE_CAP` on
 * `process.env` — the harness process *is* the creator process, since the
 * runtime runs in-process. The caps are deliberately process-wide and the
 * function returns the exact budget in force so the report records it.
 *
 * Window 02 note: this is the single place to change when `RunBudget`
 * becomes a creator-runtime parameter — the env writes below are the
 * baseline mechanism, not a placeholder.
 */
export function applyRunBudget(budget: RunBudget): RunBudget {
	const valid = validateRunBudget(budget)
	process.env.NL_RUN_TOKEN_CAP = String(valid.tokenCap)
	process.env.NL_RUN_IMAGE_CAP = String(valid.imageCap)
	return valid
}

/** Removes the budget variables (used between samples is not needed: the
 *  caps are run-wide, but tests and shutdown paths restore a clean env). */
export function clearRunBudget(): void {
	delete process.env.NL_RUN_TOKEN_CAP
	delete process.env.NL_RUN_IMAGE_CAP
}
