import type { Api, ImageContent, Model } from '@earendil-works/pi-ai'
import {
	type BuiltinProvider,
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import type { MaskedConfig } from '../../config/index.js'
import { connectionProblems, InvalidConfigError } from '../../config/preflight'
import {
	inheritUsageIdentity,
	textUsageSlots,
	usagePricing,
	usageRoles,
} from '../../usage/text-slots'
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

export function catalogCapabilities(
	config: Pick<Settings, 'model' | 'format' | 'compat'>,
): { contextWindow: number | null; vision: true | null } | null {
	const entry = catalogModel(config)
	if (!entry) return null
	return {
		contextWindow:
			entry.contextWindow !== undefined && entry.contextWindow > 0
				? entry.contextWindow
				: null,
		vision:
			Array.isArray(entry.input) && entry.input.includes('image') ? true : null,
	}
}

export function buildTextModel(config: TextConnection): Model<Format> {
	// Structured invalid-config problems (CFG-5): the first violation the
	// connection carries is thrown with the machine problem kind plus the
	// usage slot the connection was resolved for (when known), so the UI can
	// name the broken role in the creator's language. No English sentences.
	const entry = catalogModel(config)
	const catalogContext = entry?.contextWindow
	const problems = connectionProblems({
		baseUrl: config.baseUrl,
		model: config.model,
		apiKey: config.apiKey,
		contextWindow:
			config.contextWindow ??
			(catalogContext !== undefined && catalogContext > 0
				? catalogContext
				: null),
	})
	if (problems.length) {
		// 角色身份随解析后的连接对象携带（config 层在用前 stamp）；裸 slot
		// 是次一级信息。都没有时仍抛结构化 problem，只是深链精度下降。
		const identity = usageRoles.get(config)
		const slot = identity?.slot ?? textUsageSlots.get(config)
		throw new InvalidConfigError({
			problem: problems[0],
			...(identity ? { role: identity.role } : {}),
			...(slot ? { slot } : {}),
		})
	}
	let url: URL
	try {
		url = new URL(config.baseUrl)
	} catch (error) {
		// `new URL` throws only TypeError for an unparsable input; anything else
		// is a real bug and propagates. Unreachable in practice: the structured
		// check above already rejected unparsable endpoints.
		if (!(error instanceof TypeError)) throw error
		throw new InvalidConfigError({ problem: 'missing_url' })
	}
	const contextWindow = config.contextWindow ?? entry?.contextWindow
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
	inheritUsageIdentity(config, model)
	// A catalog entry with all-zero rates is the unpriced fallback `zeroCost`
	// in everything but object identity — treat both the same: without a real
	// rate card the usage rows are honestly unpriced, and a reported zero cost
	// is noise rather than information.
	usagePricing.set(
		model,
		entry !== undefined &&
			(entry.cost.input !== 0 ||
				entry.cost.output !== 0 ||
				entry.cost.cacheRead !== 0 ||
				entry.cost.cacheWrite !== 0),
	)
	return model
}

/**
 * Whether a model connection supports long (extended-retention) prompt cache
 * writes. This is an explicit capability declaration, never a guess: the
 * single source is the catalog/preset `compat.supportsLongCacheRetention`
 * flag carried on the model (set from the catalog entry or an explicit compat
 * preset in `buildTextModel`). When the declaration is absent, the fallback is
 * purely a function of the wire API protocol — a protocol-level fact about
 * whether the format even carries a cache-retention key — and never of the
 * endpoint hostname, provider name, or model id. `openai-completions` has no
 * protocol-level long-retention guarantee, so an undeclared connection
 * conservatively reports no support; operators opt in by pinning a compat
 * preset whose catalog entry declares the capability.
 */
export function supportsLongCacheRetention(model: Model<Api>): boolean {
	const compat = model.compat as
		| { supportsLongCacheRetention?: boolean }
		| undefined
	if (compat?.supportsLongCacheRetention !== undefined)
		return compat.supportsLongCacheRetention
	return (
		model.api === 'anthropic-messages' ||
		model.api === 'openai-responses' ||
		model.api === 'bedrock-converse-stream'
	)
}
