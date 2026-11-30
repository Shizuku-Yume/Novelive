import type { Api, ImageContent, Model } from '@earendil-works/pi-ai'
import {
	type BuiltinProvider,
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import type { MaskedConfig } from '../../config/index.js'
import { textUsageSlots } from '../../usage/text-slots'
import { TextModelError } from './errors.js'
import { zeroCost } from './usage.js'

type Settings = MaskedConfig['models']['fast']
type Format = Settings['format']

export type TextConnection = Omit<Settings, 'apiKeyMasked'> & {
	apiKey: string
	/** Provider-model vision capability, resolved at the config layer. */
	vision?: boolean
}

const vendors: Record<Exclude<Settings['compat'], 'auto'>, BuiltinProvider> = {
	openai: 'openai',
	deepseek: 'deepseek',
	qwen: 'qwen-token-plan',
	zhipu: 'zai',
	openrouter: 'openrouter',
	'anthropic-compat': 'anthropic',
}

export const textConnectionImage: ImageContent = {
	type: 'image',
	mimeType: 'image/png',
	data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
}

function vendor(config: Pick<Settings, 'format' | 'compat'>) {
	return config.compat === 'auto'
		? config.format === 'anthropic-messages'
			? 'anthropic'
			: 'openai'
		: vendors[config.compat]
}

function catalogModel(config: Pick<Settings, 'model' | 'format' | 'compat'>) {
	const preferred = vendor(config)
	const matches = [
		preferred,
		...getBuiltinProviders().filter((id) => id !== preferred),
	].flatMap((id) =>
		getBuiltinModels(id).filter((model) => model.id === config.model),
	)
	return (
		matches.find(
			(model) => model.provider === preferred && model.api === config.format,
		) ??
		matches.find((model) => model.provider === preferred) ??
		matches.find((model) => model.api === config.format) ??
		matches[0]
	)
}

export function suggestContextWindow(
	config: Pick<Settings, 'model' | 'format' | 'compat'>,
) {
	const context = catalogModel(config)?.contextWindow
	return context !== undefined && context > 0 ? context : null
}

export function buildTextModel(config: TextConnection): Model<Format> {
	let url: URL
	try {
		url = new URL(config.baseUrl)
	} catch {
		throw new TextModelError(
			'invalid_config',
			'Enter a valid model endpoint URL',
		)
	}
	if (
		!['http:', 'https:'].includes(url.protocol) ||
		url.username ||
		url.password ||
		!config.model.trim() ||
		!config.apiKey.trim()
	) {
		throw new TextModelError(
			'invalid_config',
			'Enter a model, API key, and HTTP(S) endpoint',
		)
	}
	const entry = catalogModel(config)
	const contextWindow = config.contextWindow ?? entry?.contextWindow
	if (contextWindow === undefined || !Number.isSafeInteger(contextWindow)) {
		throw new TextModelError(
			'invalid_config',
			'Enter the model context window in tokens',
		)
	}
	const provider = config.compat === 'auto' ? 'custom' : vendor(config)
	// Relay and custom endpoints inherit the catalog compat of the configured
	// wire format (strict mode, thinking format, token field); requiring a
	// provider match would silently drop every capability behind a relay.
	// pi-ai openai-completions only sends `prompt_cache_key` in 'auto' mode
	// against api.openai.com or with long retention — a relayed or custom
	// endpoint with default short retention would drop the key, and the key
	// is what routes the request to the cache-owning backend (spec §2.3).
	// 'enabled' sends it whenever caching is active and a sessionId is
	// present; endpoints that reject the field can pin a compat preset.
	// openai-responses already sends the key whenever caching is active in
	// 'auto' mode, so only openai-completions needs the explicit mode.
	// An explicit `qwen` preset is the operator's wire-format choice and wins
	// over the catalog entry: the token-plan endpoint only accepts the legacy
	// `max_tokens` field regardless of which model sits behind it.
	let compat: NonNullable<Model<Format>['compat']> | undefined =
		config.compat === 'qwen' && config.format === 'openai-completions'
			? {
					supportsStore: false,
					supportsDeveloperRole: false,
					maxTokensField: 'max_tokens' as const,
				}
			: entry && entry.api === config.format
				? entry.compat
				: undefined
	if (config.format === 'openai-completions')
		compat = { ...compat, promptCacheKeyMode: 'enabled' }
	const normalizedUrl = url.href.replace(/\/$/, '')
	const model: Model<Format> = {
		id: config.model,
		name: entry?.name ?? config.model,
		api: config.format,
		provider,
		baseUrl:
			config.format === 'anthropic-messages'
				? normalizedUrl.replace(/\/v1$/, '')
				: normalizedUrl,
		input: config.vision === true ? ['text', 'image'] : ['text'],
		cost: entry?.cost ?? zeroCost,
		reasoning: entry?.reasoning ?? false,
		// The thinking-level map is a model capability, not a wire-format
		// property: null entries mark levels the model cannot do at all (most
		// importantly `off` for always-reasoning models), and pi-ai needs them
		// on every API to avoid sending an unsupported effort. Relayed connections
		// would otherwise lose the map whenever the catalog entry is compiled
		// for a different wire format than the configured one.
		thinkingLevelMap: entry?.thinkingLevelMap,
		contextWindow,
		maxTokens: Math.min(
			contextWindow,
			config.maxOutputTokens ??
				entry?.maxTokens ??
				Math.floor(contextWindow / 2),
			entry?.maxTokens ?? contextWindow,
		),
		compat,
	}
	const slot = textUsageSlots.get(config)
	if (slot) textUsageSlots.set(model, slot)
	return model
}

export function supportsLongCacheRetention(model: Model<Api>): boolean {
	const compat = model.compat as
		| { supportsLongCacheRetention?: boolean }
		| undefined
	if (compat?.supportsLongCacheRetention !== undefined)
		return compat.supportsLongCacheRetention
	if (model.api === 'openai-completions') {
		const { provider, baseUrl } = model
		if (
			provider === 'together' ||
			baseUrl.includes('api.together.ai') ||
			baseUrl.includes('api.together.xyz') ||
			provider === 'cloudflare-workers-ai' ||
			baseUrl.includes('api.cloudflare.com') ||
			provider === 'cloudflare-ai-gateway' ||
			baseUrl.includes('gateway.ai.cloudflare.com') ||
			provider === 'nvidia' ||
			baseUrl.includes('integrate.api.nvidia.com') ||
			provider === 'ant-ling' ||
			baseUrl.includes('api.ant-ling.com')
		)
			return false
		return true
	}
	return (
		model.api === 'anthropic-messages' ||
		model.api === 'openai-responses' ||
		model.api === 'bedrock-converse-stream'
	)
}
