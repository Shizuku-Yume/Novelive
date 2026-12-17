import {
	type Api,
	getSupportedThinkingLevels,
	type Model,
	type ThinkingLevel,
} from '@earendil-works/pi-ai'
import {
	type BuiltinProvider,
	getBuiltinModels,
	getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all'
import type {
	ModelRef,
	ProviderModel,
	RoleModelBinding,
} from '../../contract/config-schema'
import type { CrewRoleDto as CrewRole } from '../../contract/refs'

export type CrewTextSlot = 'fast' | 'main' | 'writing' | 'visual'

export type CrewTextFormat =
	| 'openai-completions'
	| 'openai-responses'
	| 'anthropic-messages'

export type CrewTextCompat =
	| 'auto'
	| 'openai'
	| 'deepseek'
	| 'qwen'
	| 'zhipu'
	| 'openrouter'
	| 'anthropic-compat'

export type CrewModelRef = ModelRef
export type CrewRoleModelBinding = RoleModelBinding

export interface CrewTextSlotConfig {
	baseUrl: string
	model: string
	format: CrewTextFormat
	compat: CrewTextCompat
	contextWindow?: number | null
	maxOutputTokens?: number | null
	apiKey?: string
}

export interface CrewInheritedTextSlotConfig extends CrewTextSlotConfig {
	inheritFast: boolean
}

export type CrewProviderModel = ProviderModel

export interface CrewModelProvider {
	id: string
	name: string
	format: CrewTextFormat
	compat: CrewTextCompat
	baseUrl: string
	apiKey?: string
	models: readonly CrewProviderModel[]
}

export type CrewProductionRoleKey = CrewRole | 'painterVariant'

export interface CrewConfigLike {
	creationDefaults?: import('../../contract/settings').CreationDefaults
	workflowPresets?: {
		name: string
		steps: import('../../contract/settings').WorkflowStepDto[]
	}[]
	models?: {
		image?: { concurrency: number }
		fast?: CrewTextSlotConfig
		main?: CrewInheritedTextSlotConfig
		writing?: CrewInheritedTextSlotConfig
		visual?: CrewInheritedTextSlotConfig
	}
	providers?: readonly CrewModelProvider[]
	assignments?: {
		fast?: CrewModelRef | null
		main?: CrewModelRef | null
		writing?: CrewModelRef | null
		visual?: CrewModelRef | null
		image?: CrewModelRef | null
	}
	production?: {
		writer?: import('../../contract/config-schema').WriterSettings
		roleSettings?: Partial<
			Record<
				CrewRole,
				import('../../contract/settings').RolePreference | undefined
			>
		>
		roleFastModels?: WorkRoleModelOverrides
		roleModels?: Partial<
			Record<CrewProductionRoleKey, CrewRoleModelBinding | undefined>
		>
	}
}

export type WorkRoleModelOverrides = Partial<
	Record<CrewProductionRoleKey, CrewRoleModelBinding | undefined>
>

export interface ResolvedCrewTextModel {
	thinkingLevel?: ModelRef['thinkingLevel']
	thinkingLevels?: ProviderModel['thinkingLevels']
	baseUrl: string
	model: string
	format: CrewTextFormat
	compat: CrewTextCompat
	contextWindow: number | null
	maxOutputTokens?: number | null
	apiKey: string
	vision?: boolean
}

export type ResolvedCrewModelSlot =
	| {
			ok: true
			role: CrewRole
			slot: CrewTextSlot
			isPainterVariant: boolean
			directRef?: CrewModelRef
			resolved: ResolvedCrewTextModel
			provider?: { id: string; name: string }
			modelLabel?: string
			source: 'provider' | 'legacy' | 'unassigned'
			fallbackFrom?: CrewTextSlot
	  }
	| {
			ok: false
			role: 'art_supervisor'
			reason: 'vision_required'
			slot: 'visual'
			userMessage: string
			canSkipSupervisor: true
	  }

export const CREW_ROLE_MODEL_DEFAULTS = {
	producer: 'main',
	archivist: 'fast',
	writer: 'writing',
	reviewer: 'main',
	director: 'main',
	painter: 'main',
	art_supervisor: 'visual',
} as const satisfies Record<CrewRole, CrewTextSlot>

export const PAINTER_VARIANT_DEFAULT_SLOT: CrewTextSlot = 'fast'

export const ROLE_MODEL_FALLBACK_CHAIN: Readonly<
	Record<CrewRole, readonly CrewTextSlot[]>
> = {
	producer: ['main'],
	archivist: ['fast', 'main'],
	writer: ['writing', 'main'],
	reviewer: ['main'],
	director: ['main'],
	painter: ['main'],
	art_supervisor: ['visual', 'main'],
}

export const PAINTER_VARIANT_FALLBACK_CHAIN: readonly CrewTextSlot[] = [
	'fast',
	'main',
]

const COMPAT_VENDORS: Record<
	Exclude<CrewTextCompat, 'auto'>,
	BuiltinProvider
> = {
	openai: 'openai',
	deepseek: 'deepseek',
	qwen: 'qwen-token-plan',
	zhipu: 'zai',
	openrouter: 'openrouter',
	'anthropic-compat': 'anthropic',
}

function findProviderModel(
	providers: readonly CrewModelProvider[] | undefined,
	ref: CrewModelRef | null | undefined,
): { provider: CrewModelProvider; model: CrewProviderModel } | undefined {
	if (!providers || !ref) return undefined
	const provider = providers.find(({ id }) => id === ref.providerId)
	const model = provider?.models.find(({ id }) => id === ref.modelId)
	return provider && model ? { provider, model } : undefined
}

function providerTextHit(
	config: CrewConfigLike,
	slot: CrewTextSlot,
): { provider: CrewModelProvider; model: CrewProviderModel } | undefined {
	const hit = findProviderModel(config.providers, config.assignments?.[slot])
	return hit && hit.model.kind === 'text' ? hit : undefined
}

function emptyLegacySlot(slot: CrewTextSlot): CrewTextSlotConfig {
	return {
		baseUrl: '',
		model: '',
		format: 'openai-completions',
		compat: 'auto',
		contextWindow: null,
		apiKey: '',
		...(slot === 'visual' ? {} : {}),
	}
}

function readLegacyTextSlot(
	config: CrewConfigLike,
	slot: CrewTextSlot,
): CrewTextSlotConfig {
	const fast = config.models?.fast ?? emptyLegacySlot('fast')
	if (slot === 'fast') {
		return fast
	}
	const entry = config.models?.[slot]
	if (!entry) {
		return emptyLegacySlot(slot)
	}
	if (!entry.inheritFast) {
		return entry
	}
	return {
		...entry,
		format: fast.format,
		compat: fast.compat,
		baseUrl: fast.baseUrl,
		apiKey: fast.apiKey ?? '',
	}
}

function isSlotConfigured(config: CrewConfigLike, slot: CrewTextSlot): boolean {
	if (providerTextHit(config, slot)) return true
	const legacy = readLegacyTextSlot(config, slot)
	return Boolean(legacy.model.trim())
}

type ModelKey = Pick<ResolvedCrewTextModel, 'model' | 'format' | 'compat'>

export function vendor(config: Pick<ModelKey, 'format' | 'compat'>) {
	return config.compat === 'auto'
		? config.format === 'anthropic-messages'
			? 'anthropic'
			: 'openai'
		: COMPAT_VENDORS[config.compat]
}

export function stripVendor(id: string): string {
	return id.slice(id.indexOf('/') + 1)
}

const builtinModels: Model<Api>[] = getBuiltinProviders().flatMap((id) =>
	getBuiltinModels(id),
)

// Enrichment and actual requests must agree on the same entry behind a relay.
export function catalogModel(config: ModelKey): Model<Api> | undefined {
	const raw = config.model.trim().toLowerCase()
	if (!raw) return undefined
	const preferred = vendor(config)
	let matches = builtinModels.filter((m) => m.id.toLowerCase() === raw)
	if (!matches.length) {
		const bare = stripVendor(raw)
		matches = builtinModels.filter(
			(m) => stripVendor(m.id.toLowerCase()) === bare,
		)
	}
	return (
		matches.find((m) => m.provider === preferred && m.api === config.format) ??
		matches.find((m) => m.provider === preferred) ??
		matches.find((m) => m.api === config.format) ??
		matches[0]
	)
}

export const defaultThinkingLevels: ThinkingLevel[] = ['low', 'medium', 'high']

export function supportedLevels(
	entry: Model<Api> | undefined,
	format: CrewTextFormat,
	requested?: ThinkingLevel[],
): ThinkingLevel[] {
	const compat =
		entry?.api === format && format === 'openai-completions'
			? (entry as Model<'openai-completions'>).compat
			: undefined
	// A boolean thinking toggle is not a graded effort control. ant-ling
	// carries the mapped effort in its own nested reasoning field.
	if (
		compat?.supportsReasoningEffort === false &&
		compat.thinkingFormat !== 'ant-ling'
	)
		return []
	const allowed = entry
		? getSupportedThinkingLevels(entry).filter((level) => level !== 'off')
		: undefined
	const levels =
		requested && allowed
			? requested.filter((level) => allowed.includes(level))
			: (requested ?? allowed ?? defaultThinkingLevels)
	// Non-adaptive Messages uses token budgets; pi folds xhigh/max to high.
	if (
		format === 'anthropic-messages' &&
		!(
			entry?.api === format &&
			(entry as Model<'anthropic-messages'>).compat?.forceAdaptiveThinking
		)
	)
		return levels.filter((level) => level !== 'xhigh' && level !== 'max')
	return levels
}

export function hasCrewModelVision(resolved: ResolvedCrewTextModel): boolean {
	if (resolved.vision !== undefined) {
		return resolved.vision === true
	}
	return catalogModel(resolved)?.input.includes('image') === true
}

export function providerTextConnection(
	hit: {
		provider: CrewModelProvider
		model: CrewProviderModel
	},
	thinkingLevel?: ModelRef['thinkingLevel'],
): ResolvedCrewTextModel {
	return {
		format: hit.provider.format,
		compat: hit.provider.compat,
		baseUrl: hit.provider.baseUrl,
		apiKey: hit.provider.apiKey ?? '',
		model: hit.model.name,
		thinkingLevels: hit.model.thinkingLevels,
		thinkingLevel,
		contextWindow: hit.model.contextWindow ?? null,
		...(hit.model.maxOutputTokens !== undefined
			? { maxOutputTokens: hit.model.maxOutputTokens }
			: {}),
		vision: Boolean(hit.model.vision),
	}
}

function buildSlotBinding(
	config: CrewConfigLike,
	role: CrewRole,
	slot: CrewTextSlot,
	isPainterVariant: boolean,
	fallbackFrom?: CrewTextSlot,
): Extract<ResolvedCrewModelSlot, { ok: true }> {
	const hit = providerTextHit(config, slot)
	if (hit) {
		return {
			ok: true,
			role,
			slot,
			isPainterVariant,
			resolved: providerTextConnection(
				hit,
				config.assignments?.[slot]?.thinkingLevel,
			),
			provider: { id: hit.provider.id, name: hit.provider.name },
			modelLabel: hit.model.label?.trim() || undefined,
			source: 'provider',
			...(fallbackFrom && fallbackFrom !== slot ? { fallbackFrom } : {}),
		}
	}
	const legacy = readLegacyTextSlot(config, slot)
	const resolved: ResolvedCrewTextModel = {
		baseUrl: legacy.baseUrl,
		model: legacy.model,
		format: legacy.format,
		compat: legacy.compat,
		contextWindow: legacy.contextWindow ?? null,
		...(legacy.maxOutputTokens !== undefined
			? { maxOutputTokens: legacy.maxOutputTokens }
			: {}),
		apiKey: legacy.apiKey ?? '',
		...(slot === 'visual' && legacy.model.trim() ? { vision: true } : {}),
	}
	return {
		ok: true,
		role,
		slot,
		isPainterVariant,
		resolved,
		source: legacy.model.trim() ? 'legacy' : 'unassigned',
		...(fallbackFrom && fallbackFrom !== slot ? { fallbackFrom } : {}),
	}
}

function visionRequiredResult(): Extract<ResolvedCrewModelSlot, { ok: false }> {
	return {
		ok: false,
		role: 'art_supervisor',
		reason: 'vision_required',
		slot: 'visual',
		userMessage:
			'美术监修需要具备识图（视觉输入）能力的模型，但当前「视觉」与「主模型」均未配置视觉模型。请前往「设置 → 模型」配置视觉模型，或在当前作品设置中跳过美术监修步骤。',
		canSkipSupervisor: true,
	}
}

function resolveArtSupervisorBinding(
	config: CrewConfigLike,
	requestedBinding: CrewTextSlot | ModelRef | undefined,
): ResolvedCrewModelSlot {
	if (typeof requestedBinding === 'object') {
		const hit = findProviderModel(config.providers, requestedBinding)
		if (hit && hit.model.kind === 'text') {
			const resolved = providerTextConnection(
				hit,
				requestedBinding.thinkingLevel,
			)
			if (!hasCrewModelVision(resolved)) {
				return visionRequiredResult()
			}
			return {
				ok: true,
				role: 'art_supervisor',
				slot: 'visual',
				isPainterVariant: false,
				directRef: requestedBinding,
				resolved,
				provider: { id: hit.provider.id, name: hit.provider.name },
				modelLabel: hit.model.label?.trim() || undefined,
				source: 'provider',
			}
		}
	}

	if (typeof requestedBinding === 'string' && requestedBinding !== 'visual') {
		const candidate = buildSlotBinding(
			config,
			'art_supervisor',
			requestedBinding,
			false,
		)
		if (
			candidate.source === 'unassigned' ||
			!hasCrewModelVision(candidate.resolved)
		) {
			return visionRequiredResult()
		}
		return candidate
	}

	if (isSlotConfigured(config, 'visual')) {
		const visualBinding = buildSlotBinding(
			config,
			'art_supervisor',
			'visual',
			false,
		)
		if (hasCrewModelVision(visualBinding.resolved)) {
			return visualBinding
		}
	}

	if (isSlotConfigured(config, 'main')) {
		const mainBinding = buildSlotBinding(
			config,
			'art_supervisor',
			'main',
			false,
			'visual',
		)
		if (hasCrewModelVision(mainBinding.resolved)) {
			return {
				...mainBinding,
				resolved: {
					...mainBinding.resolved,
					vision: true,
				},
			}
		}
	}

	return visionRequiredResult()
}

export function resolveCrewRoleModel(
	config: CrewConfigLike,
	role: CrewRole,
	options?: {
		workOverrides?: WorkRoleModelOverrides
		workFastOverrides?: WorkRoleModelOverrides
		stepBinding?: CrewRoleModelBinding
		fast?: boolean
		isPainterVariant?: boolean
	},
): ResolvedCrewModelSlot {
	const isPainterVariant =
		role === 'painter' && Boolean(options?.isPainterVariant)
	const roleKey: CrewProductionRoleKey = isPainterVariant
		? 'painterVariant'
		: role
	const binding =
		options?.stepBinding ??
		(options?.fast
			? (options.workFastOverrides?.[roleKey] ??
				config.production?.roleFastModels?.[roleKey])
			: undefined) ??
		options?.workOverrides?.[roleKey] ??
		config.production?.roleModels?.[roleKey]

	const override = typeof binding === 'object' && 'slot' in binding
	const selected = resolveBinding(
		config,
		role,
		isPainterVariant,
		override ? binding.slot : binding,
	)
	if (selected.ok && override)
		selected.resolved.thinkingLevel = binding.thinkingLevel
	return selected
}

function resolveBinding(
	config: CrewConfigLike,
	role: CrewRole,
	isPainterVariant: boolean,
	binding: CrewTextSlot | ModelRef | undefined,
): ResolvedCrewModelSlot {
	if (role === 'art_supervisor') {
		return resolveArtSupervisorBinding(config, binding)
	}

	const defaultSlot = isPainterVariant
		? PAINTER_VARIANT_DEFAULT_SLOT
		: CREW_ROLE_MODEL_DEFAULTS[role]
	const fallbackChain = isPainterVariant
		? PAINTER_VARIANT_FALLBACK_CHAIN
		: ROLE_MODEL_FALLBACK_CHAIN[role]

	if (typeof binding === 'object') {
		const hit = findProviderModel(config.providers, binding)
		if (hit && hit.model.kind === 'text') {
			return {
				ok: true,
				role,
				slot: defaultSlot,
				isPainterVariant,
				directRef: binding,
				resolved: providerTextConnection(hit, binding.thinkingLevel),
				provider: { id: hit.provider.id, name: hit.provider.name },
				modelLabel: hit.model.label?.trim() || undefined,
				source: 'provider',
			}
		}
	}

	if (typeof binding === 'string' && binding !== defaultSlot) {
		const effectiveSlot =
			!isSlotConfigured(config, binding) &&
			(binding === 'fast' || binding === 'writing') &&
			isSlotConfigured(config, 'main')
				? 'main'
				: binding
		return buildSlotBinding(
			config,
			role,
			effectiveSlot,
			isPainterVariant,
			effectiveSlot !== binding ? binding : undefined,
		)
	}

	for (const candidateSlot of fallbackChain) {
		if (isSlotConfigured(config, candidateSlot)) {
			return buildSlotBinding(
				config,
				role,
				candidateSlot,
				isPainterVariant,
				candidateSlot !== defaultSlot ? defaultSlot : undefined,
			)
		}
	}

	return buildSlotBinding(config, role, defaultSlot, isPainterVariant)
}
