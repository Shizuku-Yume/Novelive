import { withTextSlot } from '../usage/text-slots'
import { validateReplacementRegex } from './replacements'
import type {
	Config,
	ModelAssignments,
	ModelProvider,
	ModelRef,
	ProductionSettings,
	TextSlot,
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

export type ResolvedTextModel = Config['models']['fast'] & {
	/** Provider-model vision capability; legacy visual slot implies it. */
	vision?: boolean
}

export function textModel(config: Config, slot: TextSlot): ResolvedTextModel {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	if (hit && hit.model.kind === 'text') {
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
		)
	}
	const { models } = config
	const legacy = (resolved: Config['models']['fast']): ResolvedTextModel =>
		slot === 'visual' ? { ...resolved, vision: true } : resolved
	if (slot === 'fast') return withTextSlot(legacy(models.fast), slot)
	const { inheritFast, ...model } = models[slot]
	if (!inheritFast) return withTextSlot(legacy(model), slot)
	const { format, compat, baseUrl, apiKey } = models.fast
	return withTextSlot(
		legacy({ ...model, format, compat, baseUrl, apiKey }),
		slot,
	)
}

const visionRoles: Record<string, true> = {
	visual: true,
	'reviewer-visual': true,
	'illustration-screening': true,
}

function connectionDescription(
	config: Config,
	slot: TextSlot,
	resolved: ResolvedTextModel,
): string {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	if (hit && hit.model.kind === 'text') {
		const modelName = hit.model.label?.trim() || hit.model.name
		return `${hit.provider.name} / ${modelName}`
	}
	return resolved.model.trim()
		? `${resolved.model} (${resolved.baseUrl})`
		: resolved.baseUrl
}

export function requireVisionForRole(
	role: string,
	config: Config,
	slot: TextSlot,
	resolved: ResolvedTextModel,
): ResolvedTextModel {
	if (visionRoles[role] && resolved.vision !== true) {
		const connection = connectionDescription(config, slot, resolved)
		throw Object.assign(
			new Error(
				`角色 ${role} 所用连接「${connection}」不支持图片输入，请在模型设置中开启识图或改用支持识图的模型。`,
			),
			{ code: 'vision_unsupported' as const },
		)
	}
	return resolved
}

export function imageModel(config: Config): Config['models']['image'] {
	const hit = findProviderModel(config.providers, config.assignments?.image)
	if (hit && hit.model.kind === 'image') {
		return {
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
		}
	}
	return config.models.image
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
