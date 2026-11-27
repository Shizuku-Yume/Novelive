/**
 * Writes the spec §5 eval model configuration into a fresh data directory's
 * config store. The exact model set is fixed — baseline and candidate runs
 * must use identical models or the comparison is meaningless, and every
 * model must be on the eval whitelist (`tools/eval/lib/models.ts`).
 *
 * Endpoint layout (spec §5 as amended + .env.local documentation):
 *  - anthropic-messages connections use the relay ROOT address as-is;
 *  - OpenAI-format connections (completions and responses) use root + /v1;
 *  - the image slot is an OpenAI-images style endpoint, so /v1 too.
 *
 * Slot assignment: main = devin-swe-2-1 (openai-responses), writing =
 * devin-swe-2-1 (openai-completions), fast = deepseek-v4.1-flash
 * (anthropic-messages), visual = gemini-3.8-flash (openai-completions),
 * image = gpt-image-2.6-sunburst.
 */
import type { ConfigStore } from '../../../packages/creator/src/config'
import type { CommandInput } from '../../../packages/creator/src/contract'
import type { EvalModelConfig } from '../types'
import type { RelayCredentials } from './driver-env'
import { EVAL_SLOT_MODELS, requireWhitelistedModels } from './models'

const DEVIN_CONTEXT_WINDOW = 1_000_000
const DEVIN_MAX_OUTPUT = 128_000
const DEEPSEEK_CONTEXT_WINDOW = 1_000_000
const DEEPSEEK_MAX_OUTPUT = 128_000
const VISUAL_CONTEXT_WINDOW = 1_048_576
const VISUAL_MAX_OUTPUT = 65_536

/**
 * Applies the eval model configuration through the config store API — the
 * same path the settings UI takes (`config.update`). Every slot sets
 * `inheritFast: false` except where inheriting is semantically impossible
 * anyway, because the slots deliberately differ in format and endpoint:
 * fast is the sole anthropic-messages connection, main is openai-responses,
 * writing/visual are openai-completions.
 */
export async function writeEvalModelConfig(
	config: ConfigStore,
	relay: RelayCredentials,
): Promise<EvalModelConfig[]> {
	const openaiBaseUrl = `${relay.baseUrl}/v1`
	const patch: CommandInput<'config.update'> = {
		language: 'zh-CN',
		models: {
			fast: {
				baseUrl: relay.baseUrl,
				apiKey: relay.apiKey,
				format: 'anthropic-messages',
				compat: 'auto',
				model: EVAL_SLOT_MODELS.fast,
				contextWindow: DEEPSEEK_CONTEXT_WINDOW,
				maxOutputTokens: DEEPSEEK_MAX_OUTPUT,
			},
			main: {
				baseUrl: openaiBaseUrl,
				apiKey: relay.apiKey,
				format: 'openai-responses',
				compat: 'auto',
				model: EVAL_SLOT_MODELS.main,
				contextWindow: DEVIN_CONTEXT_WINDOW,
				maxOutputTokens: DEVIN_MAX_OUTPUT,
				inheritFast: false,
			},
			writing: {
				baseUrl: openaiBaseUrl,
				apiKey: relay.apiKey,
				format: 'openai-completions',
				compat: 'auto',
				model: EVAL_SLOT_MODELS.writing,
				contextWindow: DEVIN_CONTEXT_WINDOW,
				maxOutputTokens: DEVIN_MAX_OUTPUT,
				inheritFast: false,
			},
			visual: {
				baseUrl: openaiBaseUrl,
				apiKey: relay.apiKey,
				format: 'openai-completions',
				compat: 'auto',
				model: EVAL_SLOT_MODELS.visual,
				contextWindow: VISUAL_CONTEXT_WINDOW,
				maxOutputTokens: VISUAL_MAX_OUTPUT,
				inheritFast: false,
			},
			image: {
				baseUrl: openaiBaseUrl,
				apiKey: relay.apiKey,
				model: EVAL_SLOT_MODELS.image,
				concurrency: 4,
				retries: 2,
				quality: 'high',
				nativeMaxEdge: 1536,
				postProcess: 'single',
				upscaleTier: 'anime',
			},
		},
	}
	const configured = [
		EVAL_SLOT_MODELS.main,
		EVAL_SLOT_MODELS.writing,
		EVAL_SLOT_MODELS.fast,
		EVAL_SLOT_MODELS.visual,
		EVAL_SLOT_MODELS.image,
	]
	requireWhitelistedModels(configured, 'eval model config')
	await config.update(patch)
	return [
		{
			role: 'main',
			model: EVAL_SLOT_MODELS.main,
			provider: 'openai-responses',
		},
		{
			role: 'writing',
			model: EVAL_SLOT_MODELS.writing,
			provider: 'openai-completions',
		},
		{
			role: 'fast',
			model: EVAL_SLOT_MODELS.fast,
			provider: 'anthropic-messages',
		},
		{
			role: 'visual',
			model: EVAL_SLOT_MODELS.visual,
			provider: 'openai-completions',
		},
		{
			role: 'image',
			model: EVAL_SLOT_MODELS.image,
			provider: 'openai-images',
		},
		{
			role: 'judge',
			model: EVAL_SLOT_MODELS.judge,
			provider: 'openai-responses',
		},
	]
}
