/**
 * Run budget enforcement for eval runs.
 *
 * Spec §0.4 / §5: budgets are passed explicitly as `RunBudget` to the creator
 * runtime — nothing reads or writes `NL_RUN_*` environment variables.
 * `validateRunBudget` enforces the spec §5 hard caps (15,000,000 tokens and
 * 30 images per eval run), and `applyRunBudget` / `remainingRunBudget` produce
 * the `RunBudget` consumed by `packages/creator/src/usage/spend.ts`.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { catalogBilling } from '../../../packages/creator/src/models/catalog/billing'
import type { RunBudget as CreatorRunBudget } from '../../../packages/creator/src/usage/spend'

/** Hard limits from spec §5 — no eval run may exceed these. */
export const EVAL_HARD_TOKEN_CAP = 15_000_000
export const EVAL_HARD_IMAGE_CAP = 30

export type EvalBudget = {
	/** Total token cap (input + output + cache) across the whole eval run. */
	tokenCap: number
	/** Total generated-image cap across the whole eval run. */
	imageCap: number
}

export type EvalRunBudgetOptions = {
	runId?: string
	softFraction?: number
	usageCsv?: string
}

function validCap(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new Error(`${name} must be a positive integer, got ${value}`)
	return value
}

export function validateRunBudget(budget: EvalBudget): EvalBudget {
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
 * Validates the CLI caps against spec §5 hard limits and constructs an
 * explicit `RunBudget` for `createCreatorRuntime`. The billing declarations
 * are the catalog entries of the whitelisted eval models
 * (`tools/eval/lib/models.ts`) — the same explicit data production resolves;
 * `usage/spend` itself never branches on model ids. Every eval model with
 * special accounting carries a catalog entry, so the catalog table is the
 * eval table.
 */
export function applyRunBudget(
	budget: EvalBudget,
	options: EvalRunBudgetOptions = {},
): CreatorRunBudget {
	const valid = validateRunBudget(budget)
	return {
		tokens: valid.tokenCap,
		images: valid.imageCap,
		runId: options.runId ?? 'eval',
		modelBilling: catalogBilling,
		...(options.softFraction !== undefined
			? { softFraction: options.softFraction }
			: {}),
		...(options.usageCsv !== undefined ? { usageCsv: options.usageCsv } : {}),
	}
}

/**
 * Computes the remaining `RunBudget` for the next sample in a multi-sample
 * eval invocation so cumulative spend across samples stays within the caps.
 */
export function remainingRunBudget(
	initial: EvalBudget,
	spent: { tokens: number; images: number },
	options: EvalRunBudgetOptions = {},
): CreatorRunBudget {
	const base = applyRunBudget(initial, options)
	const spentTokens = Math.max(0, Math.trunc(spent.tokens))
	const spentImages = Math.max(0, Math.trunc(spent.images))
	return {
		...base,
		tokens: Math.max(0, base.tokens - spentTokens),
		images: Math.max(0, base.images - spentImages),
	}
}

/**
 * Reads total settled + reserved spend recorded for `runId` in a sample's
 * `project.db`, or `{ tokens: 0, images: 0 }` if no reservations were written.
 */
export function readSampleSpend(
	projectDir: string,
	runId = 'eval',
): { tokens: number; images: number } {
	if (!projectDir) return { tokens: 0, images: 0 }
	const dbPath = join(projectDir, 'project.db')
	if (!existsSync(dbPath)) return { tokens: 0, images: 0 }
	using database = new DatabaseSync(dbPath, { readOnly: true })
	const hasTable = database
		.prepare(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'spend_reservation'",
		)
		.get()
	if (!hasTable) return { tokens: 0, images: 0 }
	const row = database
		.prepare(
			`SELECT COALESCE(SUM(COALESCE(actual_tokens, tokens)), 0) AS used_tokens,
				COALESCE(SUM(COALESCE(actual_images, images)), 0) AS used_images
			FROM spend_reservation
			WHERE run_id = ?`,
		)
		.get(runId) as { used_tokens: number; used_images: number } | undefined
	return {
		tokens: Number(row?.used_tokens ?? 0),
		images: Number(row?.used_images ?? 0),
	}
}
