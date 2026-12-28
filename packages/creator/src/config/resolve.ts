import { InvalidConfigError } from '../contract/config-preflight'
import { validateReplacementRegex } from '../contract/config-replacements'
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
} from '../contract/config-schema'
import {
	providerTextConnection,
	type ResolvedCrewTextModel,
} from '../infra/config'
import { type UsageConnection, withTextSlot } from '../infra/usage'
import { catalogCapabilities, textCapabilities } from './catalog'
export const defaultProduction: ProductionSettings = {
	roleModels: {},
	writer: {
		style: '叙述简洁，对白贴合角色口吻。',
		constraints: '',
		replacements: [],
	},
}

// 只在旧配置、作品和预设文件的读取边界移除退役字段。新写入仍由严格 schema 校验。
export function dropLegacyWriterSampling(writer: unknown) {
	if (writer && typeof writer === 'object' && 'sampling' in writer)
		delete writer.sampling
}

/** 每个职务只剩一个模型；差分以前真正生效的是快速那份，搬过来。 */
export function dropLegacyFastModels(production: unknown) {
	if (
		!production ||
		typeof production !== 'object' ||
		!('roleFastModels' in production)
	)
		return
	const { roleFastModels: fast, roleModels: regular } = production as {
		roleFastModels?: { painterVariant?: unknown }
		roleModels?: { painterVariant?: unknown }
	}
	if (fast?.painterVariant && regular)
		regular.painterVariant = fast.painterVariant
	delete production.roleFastModels
}

export function validWriter({ writer }: ProductionSettings) {
	for (const rule of writer.replacements) {
		if (validateReplacementRegex(rule.find, rule.flags) !== null) return false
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

function isModelRef(
	binding: RoleModelBinding | null | undefined,
): binding is ModelRef {
	return (
		typeof binding === 'object' && binding !== null && 'providerId' in binding
	)
}

function validLevel(
	hit: { provider: ModelProvider; model: ProviderModel },
	level: ModelRef['thinkingLevel'],
) {
	return (
		!level ||
		textCapabilities(providerTextConnection(hit, level)).thinkingLevel !==
			undefined
	)
}

function pruneRef(
	hit: { provider: ModelProvider; model: ProviderModel },
	ref: ModelRef,
): ModelRef {
	return validLevel(hit, ref.thinkingLevel)
		? ref
		: { providerId: ref.providerId, modelId: ref.modelId }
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
		if (hit && hit.model.kind === expectedKind)
			next[slot] = slot === 'image' ? ref : pruneRef(hit, ref)
	}
	return next
}

export function pruneRoleModels(
	providers: ModelProvider[],
	roleModels:
		| Partial<Record<ProductionRole, RoleModelBinding | null>>
		| undefined,
	assignments: ModelAssignments | undefined,
): ProductionSettings['roleModels'] {
	if (!roleModels) return {}
	const next: ProductionSettings['roleModels'] = {}
	for (const role of Object.keys(roleModelDefaults) as ProductionRole[]) {
		const binding = roleModels[role]
		if (!binding) continue
		if (isModelRef(binding)) {
			const hit = findProviderModel(providers, binding)
			if (hit && hit.model.kind === 'text') next[role] = pruneRef(hit, binding)
		} else if (typeof binding === 'object') {
			const hit = findProviderModel(providers, assignments?.[binding.slot])
			next[role] =
				hit && !validLevel(hit, binding.thinkingLevel) ? binding.slot : binding
		} else {
			next[role] = binding
		}
	}
	return next
}

export type ResolvedTextModel = ResolvedCrewTextModel

function textModelFromProviderHit(
	hit: { provider: ModelProvider; model: ProviderModel },
	slot: TextSlot,
	thinkingLevel?: ModelRef['thinkingLevel'],
): ResolvedTextModel {
	const modelName = hit.model.label?.trim() || hit.model.name
	return withTextSlot(providerTextConnection(hit, thinkingLevel), slot, {
		providerId: hit.provider.id,
		providerName: hit.provider.name,
		connection: `${hit.provider.name} / ${modelName}`,
	})
}

export function textModel(config: Config, slot: TextSlot): ResolvedTextModel {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	if (hit && hit.model.kind === 'text') {
		return textModelFromProviderHit(
			hit,
			slot,
			config.assignments?.[slot]?.thinkingLevel,
		)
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
		return withTextSlot({ ...models.fast }, slot, legacyUsage(models.fast))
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

function providerTextHit(
	config: Config,
	slot: TextSlot,
): { provider: ModelProvider; model: ProviderModel } | undefined {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	return hit && hit.model.kind === 'text' ? hit : undefined
}

function isSlotConfigured(config: Config, slot: TextSlot): boolean {
	if (providerTextHit(config, slot)) return true
	return Boolean(config.models[slot].model.trim())
}

export function hasVision(resolved: ResolvedTextModel): boolean {
	if (resolved.vision !== undefined) return resolved.vision === true
	return catalogCapabilities(resolved)?.vision === true
}

function resolveArtSupervisorSlot(config: Config): TextSlot {
	if (isSlotConfigured(config, 'visual')) return 'visual'
	if (isSlotConfigured(config, 'main')) {
		const mainResolved = textModel(config, 'main')
		if (hasVision(mainResolved)) return 'main'
	}
	return 'visual'
}

function buildSlotBinding(config: Config, slot: TextSlot): ResolvedRoleBinding {
	const hit = providerTextHit(config, slot)
	const resolved = textModel(config, slot)
	if (hit) {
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

export function resolveSlotBinding(
	config: Config,
	requestedSlot: TextSlot,
): ResolvedRoleBinding {
	const effectiveSlot =
		!isSlotConfigured(config, requestedSlot) &&
		(requestedSlot === 'fast' || requestedSlot === 'writing') &&
		isSlotConfigured(config, 'main')
			? 'main'
			: requestedSlot
	return buildSlotBinding(config, effectiveSlot)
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
				resolved: textModelFromProviderHit(
					hit,
					defaultSlot,
					binding.thinkingLevel,
				),
				provider: { id: hit.provider.id, name: hit.provider.name },
				modelLabel: hit.model.label?.trim() || undefined,
				source: 'provider',
			}
		}
	}
	const override = typeof binding === 'object' && 'slot' in binding
	const slot = override
		? binding.slot
		: typeof binding === 'string'
			? binding
			: defaultSlot
	const bound =
		role === 'art_supervisor' && slot === 'visual'
			? buildSlotBinding(config, resolveArtSupervisorSlot(config))
			: resolveSlotBinding(config, slot)
	if (
		role === 'art_supervisor' &&
		bound.slot === 'main' &&
		hasVision(bound.resolved)
	)
		bound.resolved.vision = true
	if (override) bound.resolved.thinkingLevel = binding.thinkingLevel
	return bound
}

// Roles whose duties require image input; resolution validates the
// capability for exactly these. Exported for the preflight table, which
// reports the same violation as data instead of throwing.
export const visionRoles: Record<string, true> = {
	visual: true,
	art_supervisor: true,
}

export function requireVisionForRole(
	role: string,
	slot: TextSlot,
	resolved: ResolvedTextModel,
): ResolvedTextModel {
	if (visionRoles[role] && !hasVision(resolved))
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
export function providerImageConnection(
	defaults: Config['models']['image'],
	{ provider, model }: { provider: ModelProvider; model: ProviderModel },
): Config['models']['image'] {
	return {
		...defaults,
		baseUrl: provider.baseUrl,
		apiKey: provider.apiKey,
		model: model.name,
		quality: model.quality ?? defaults.quality,
		nativeMaxEdge: model.nativeMaxEdge ?? defaults.nativeMaxEdge,
		family: model.family,
		resolution: model.resolution,
	}
}

export function imageModel(config: Config): Config['models']['image'] {
	const hit = findProviderModel(config.providers, config.assignments?.image)
	if (hit && hit.model.kind === 'image') {
		const modelName = hit.model.label?.trim() || hit.model.name
		return withTextSlot(
			providerImageConnection(config.models.image, hit),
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
		purpose: 'create',
		closeAction: 'ask',
		creationDefaults: {
			adaptation: 'balanced',
			stagingDensity: 'standard',
			requirements: '',
			outputResolution: '2K',
			fidelityReview: true,
			styleReview: false,
			workflowPreset: 'default',
			batchingMode: 'chapter_by_chapter',
		},
		notifications: {
			confirm: true,
			attention: true,
			chapterReady: true,
			workDone: true,
			sound: true,
		},
		playerDefaults: {
			textMillisecondsPerCharacter: 70,
			autoPlaySpeedMultiplier: 1,
			fontSize: 24,
			dialogueOpacity: 0.9,
			dialogueStyle: 'default',
			skipRead: false,
			characterLighting: true,
			muted: false,
			ambienceEnabled: false,
			musicEnabled: true,
			fullscreen: false,
		},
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
