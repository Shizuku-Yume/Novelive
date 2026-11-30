import type { SpendModelBilling } from '../../usage/spend'

/**
 * Explicit billing declarations for the models this repository is operated
 * with, keyed by exact model id. Reservation accounting depends on which
 * model serves a request, so every parameter is declared here as data on the
 * catalog entry (spec §2) instead of being inferred from the model id at
 * quote time; `usage/spend` itself never compares model-id strings.
 *
 * - `devin-swe-2-1` reports usage that routinely overshoots the requested
 *   output tokens, so output reservations carry a factor of 5.
 * - `gpt-image-2.6-sunburst` returns three output candidates per requested
 *   image and bills a flat per-request minimum of 31_000 tokens.
 * - `gemini-3.8-flash` bills image inputs at a flat 1120 tokens per image
 *   (default media resolution), instead of the endpoint wire format's
 *   size-based computation.
 */
export const catalogBilling: Readonly<Record<string, SpendModelBilling>> = {
	'devin-swe-2-1': { outputOvershootFactor: 5 },
	'gpt-image-2.6-sunburst': {
		imageOutputsPerRequest: 3,
		imageMinTokensPerRequest: 31_000,
	},
	'gemini-3.8-flash': { visionTokensPerImage: 1120 },
}
