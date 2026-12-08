import { type UsageConnection, withTextSlot } from '../usage/text-slots'
import { InvalidConfigError } from './preflight'
import { validateReplacementRegex } from './replacements'
import {
	type Config,
	type ModelAssignments,
	type ModelProvider,
	type ModelRef,
	type ProductionRole,
	type ProductionSettings,
	type ProviderModel,
	type RoleModelBinding,
	roleModelDefaults,
	type TextSlot,
} from './schema'
export const defaultProduction: ProductionSettings = {
	roleModels: {},
	writer: {
		defaultPresetId: 'default',
		presets: [
			{
				id: 'default',
				name: '默认',
				style: '叙述简洁，对白贴合角色口吻。',
				constraints: '',
				replacements: [],
			},
		],
	},
}

export function validWriter({ writer }: ProductionSettings) {
	const ids = new Set(writer.presets.map(({ id }) => id))
	if (ids.size !== writer.presets.length || !ids.has(writer.defaultPresetId))
		return false
	for (const preset of writer.presets) {
		for (const rule of preset.replacements) {
			if (validateReplacementRegex(rule.find, rule.flags) !== null) return false
		}
	}
	return true
}

export function validProviders(providers: ModelProvider[]) {
	const providerIds = new Set<string>()
	for (const provider of providers) {
		if (providerIds.has(provider.id)) return false
		providerIds.add(provider.id)
		const modelIds = new Set<string>()
		for (const model of provider.models) {
			if (modelIds.has(model.id)) return false
			modelIds.add(model.id)
		}
	}
	return true
}

export function findProviderModel(
	providers: ModelProvider[] | undefined,
	ref: ModelRef | null | undefined,
) {
	if (!providers || !ref) return undefined
	const provider = providers.find(({ id }) => id === ref.providerId)
	const model = provider?.models.find(({ id }) => id === ref.modelId)
	return provider && model ? { provider, model } : undefined
}

export function isModelRef(
	binding: RoleModelBinding | null | undefined,
): binding is ModelRef {
	return typeof binding === 'object' && binding !== null
}

export function pruneAssignments(
	providers: ModelProvider[],
	assignments: ModelAssignments | undefined,
): ModelAssignments {
	if (!assignments) return {}
	const next: ModelAssignments = {}
	for (const slot of ['fast', 'main', 'writing', 'visual', 'image'] as const) {
		const ref = assignments[slot]
		if (!ref) continue
		const hit = findProviderModel(providers, ref)
		const expectedKind = slot === 'image' ? 'image' : 'text'
		if (hit && hit.model.kind === expectedKind) next[slot] = ref
	}
	return next
}

export function pruneRoleModels(
	providers: ModelProvider[],
	roleModels: ProductionSettings['roleModels'] | undefined,
): ProductionSettings['roleModels'] {
	if (!roleModels) return {}
	const next: ProductionSettings['roleModels'] = {}
	for (const role of Object.keys(roleModelDefaults) as ProductionRole[]) {
		const binding = roleModels[role]
		if (!binding) continue
		if (isModelRef(binding)) {
			const hit = findProviderModel(providers, binding)
			if (hit && hit.model.kind === 'text') next[role] = binding
		} else {
			next[role] = binding
		}
	}
	return next
}

export type ResolvedTextModel = Config['models']['fast'] & {
	/** Provider-model vision capability; legacy visual slot implies it. */
	vision?: boolean
}

function textModelFromProviderHit(
	hit: { provider: ModelProvider; model: ProviderModel },
	slot: TextSlot,
): ResolvedTextModel {
	const modelName = hit.model.label?.trim() || hit.model.name
	return withTextSlot(
		{
			format: hit.provider.format,
			compat: hit.provider.compat,
			baseUrl: hit.provider.baseUrl,
			apiKey: hit.provider.apiKey,
			model: hit.model.name,
			contextWindow: hit.model.contextWindow ?? null,
			...(hit.model.maxOutputTokens !== undefined
				? { maxOutputTokens: hit.model.maxOutputTokens }
				: {}),
			...(hit.model.vision !== undefined ? { vision: hit.model.vision } : {}),
		},
		slot,
		{
			providerName: hit.provider.name,
			connection: `${hit.provider.name} / ${modelName}`,
		},
	)
}

export function textModel(config: Config, slot: TextSlot): ResolvedTextModel {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	if (hit && hit.model.kind === 'text') {
		return textModelFromProviderHit(hit, slot)
	}
	const { models } = config
	const legacy = (resolved: Config['models']['fast']): ResolvedTextModel =>
		slot === 'visual' ? { ...resolved, vision: true } : resolved
	// Legacy-slot connections have no provider identity; the connection label
	// is the model id with the endpoint host so two legacy slots pointing at
	// different endpoints still read apart in the usage table.
	const legacyUsage = (resolved: {
		model: string
		baseUrl: string
	}): UsageConnection => {
		let host = resolved.baseUrl
		try {
			host = new URL(resolved.baseUrl).host
		} catch {
			// An unparsable baseUrl is reported by the model layer's own
			// invalid_config validation; the usage label falls back to the raw
			// string so identity recording never throws first.
		}
		return {
			providerName: null,
			connection: resolved.model.trim() ? `${resolved.model} (${host})` : host,
		}
	}
	if (slot === 'fast')
		return withTextSlot(legacy(models.fast), slot, legacyUsage(models.fast))
	const { inheritFast, ...model } = models[slot]
	if (!inheritFast) return withTextSlot(legacy(model), slot, legacyUsage(model))
	const { format, compat, baseUrl, apiKey } = models.fast
	const inherited = { ...model, format, compat, baseUrl, apiKey }
	return withTextSlot(legacy(inherited), slot, legacyUsage(inherited))
}

export type ResolvedRoleBinding = {
	slot: TextSlot
	directRef?: ModelRef
	resolved: ResolvedTextModel
	provider?: { id: string; name: string }
	modelLabel?: string
	source: 'provider' | 'legacy' | 'unassigned'
}

export function resolveRoleBinding(
	config: Config,
	role: ProductionRole,
): ResolvedRoleBinding {
	const defaultSlot = roleModelDefaults[role]
	const binding = config.production?.roleModels[role]
	if (isModelRef(binding)) {
		const hit = findProviderModel(config.providers, binding)
		if (hit && hit.model.kind === 'text') {
			return {
				slot: defaultSlot,
				directRef: binding,
				resolved: textModelFromProviderHit(hit, defaultSlot),
				provider: { id: hit.provider.id, name: hit.provider.name },
				modelLabel: hit.model.label?.trim() || undefined,
				source: 'provider',
			}
		}
	}
	const slot = isModelRef(binding) ? defaultSlot : (binding ?? defaultSlot)
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	const resolved = textModel(config, slot)
	if (hit && hit.model.kind === 'text') {
		return {
			slot,
			resolved,
			provider: { id: hit.provider.id, name: hit.provider.name },
			modelLabel: hit.model.label?.trim() || undefined,
			source: 'provider',
		}
	}
	const legacy = config.models[slot]
	return {
		slot,
		resolved,
		source: legacy.model.trim() ? 'legacy' : 'unassigned',
	}
}

// Roles whose duties require image input; resolution validates the
// capability for exactly these. Exported for the preflight table, which
// reports the same violation as data instead of throwing.
export const visionRoles: Record<string, true> = {
	visual: true,
	'reviewer-visual': true,
	'illustration-screening': true,
}

export function requireVisionForRole(
	role: string,
	slot: TextSlot,
	resolved: ResolvedTextModel,
): ResolvedTextModel {
	if (visionRoles[role] && resolved.vision !== true)
		// Structured problem (CFG-5): the UI localizes and names the role with
		// a settings deep link; no sentence crosses the wire here. The wire
		// code stays `vision_unsupported` so existing UI mappings keep their
		// meaning; the machine-shaped message carries problem/role/slot.
		throw new InvalidConfigError(
			{ problem: 'vision_required', role, slot },
			'vision_unsupported',
		)
	return resolved
}

export function imageModel(config: Config): Config['models']['image'] {
	const hit = findProviderModel(config.providers, config.assignments?.image)
	if (hit && hit.model.kind === 'image') {
		const modelName = hit.model.label?.trim() || hit.model.name
		return withTextSlot(
			{
				...config.models.image,
				baseUrl: hit.provider.baseUrl,
				apiKey: hit.provider.apiKey,
				model: hit.model.name,
				...(hit.model.quality !== undefined
					? { quality: hit.model.quality }
					: {}),
				...(hit.model.nativeMaxEdge !== undefined
					? { nativeMaxEdge: hit.model.nativeMaxEdge }
					: {}),
				...(hit.model.family !== undefined ? { family: hit.model.family } : {}),
			},
			'image',
			{
				providerName: hit.provider.name,
				connection: `${hit.provider.name} / ${modelName}`,
			},
		)
	}
	// Legacy image slot: same fallback labelling as legacy text connections.
	const legacy = config.models.image
	let host = legacy.baseUrl
	try {
		host = new URL(legacy.baseUrl).host
	} catch {
		// See the text legacyUsage fallback: identity recording never throws.
	}
	return withTextSlot(legacy, 'image', {
		providerName: null,
		connection: legacy.model.trim() ? `${legacy.model} (${host})` : host,
	})
}

export function defaultConfig(): Config {
	const fast: Config['models']['fast'] = {
		format: 'openai-completions',
		compat: 'auto',
		baseUrl: 'https://api.openai.com/v1',
		model: '',
		contextWindow: null,
		apiKey: '',
	}
	return {
		theme: 'system',
		language: 'zh-CN',
		projectDir: '',
		models: {
			fast,
			main: { ...fast, inheritFast: true },
			writing: { ...fast, inheritFast: true },
			visual: { ...fast, inheritFast: true },
			image: {
				baseUrl: fast.baseUrl,
				model: '',
				apiKey: '',
				concurrency: 8,
				retries: 3,
				quality: 'high',
				nativeMaxEdge: 1536,
				postProcess: 'single',
				upscaleTier: 'anime',
			},
		},
	}
}
