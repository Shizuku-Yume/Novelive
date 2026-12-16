import type {
	CommandOutput,
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ModelSlot,
	ProviderModel,
	TextSlot,
} from '@novelive/creator/contract'
import { msg, scoped } from '../i18n'

const t = scoped('format')

export const defaultImageQuality: MaskedConfig['models']['image']['quality'] =
	'high'
export const defaultImageMaxEdge: MaskedConfig['models']['image']['nativeMaxEdge'] = 1536

export const textSlotOrder: readonly TextSlot[] = [
	'fast',
	'main',
	'writing',
	'visual',
]

export function toUpdateProvider(
	provider: MaskedModelProvider,
	apiKey?: string,
): ModelProvider {
	const { apiKeyMasked, apiKeyLength: _apiKeyLength, ...rest } = provider
	return {
		...rest,
		apiKey: apiKey ?? apiKeyMasked,
	}
}

export function toUpdateProviders(
	providers: MaskedModelProvider[],
	override?: { id: string; provider: ModelProvider },
): ModelProvider[] {
	return providers.map((item) =>
		override && item.id === override.id
			? override.provider
			: toUpdateProvider(item),
	)
}

export function formatTokenCount(
	tokens: number | null | undefined,
	wanUnit?: string,
): string {
	if (!tokens) return ''
	if (wanUnit) {
		if (tokens >= 10_000) {
			const wan = (tokens / 10_000).toFixed(1).replace(/\.0$/, '')
			return `${wan}${wanUnit}`
		}
		return String(tokens)
	}
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
	}
	if (tokens >= 1_000) {
		return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}K`
	}
	return String(tokens)
}

export function modelDisplayName(model: ProviderModel): string {
	return model.label?.trim() || model.name
}

export function hasLegacyModels(config: MaskedConfig): boolean {
	if (config.providers.length > 0) return false
	return (
		Boolean(config.models.fast.model.trim()) ||
		Boolean(config.models.main.model.trim()) ||
		Boolean(config.models.writing.model.trim()) ||
		Boolean(config.models.visual.model.trim()) ||
		Boolean(config.models.image.model.trim())
	)
}

export function findAssignedModel(
	config: MaskedConfig,
	slot: ModelSlot,
): { provider: MaskedModelProvider; model: ProviderModel } | undefined {
	const ref = config.assignments[slot]
	if (!ref) return undefined
	const provider = config.providers.find(({ id }) => id === ref.providerId)
	const model = provider?.models.find(({ id }) => id === ref.modelId)
	return provider && model ? { provider, model } : undefined
}

export function assignedSlotsForModel(
	config: MaskedConfig,
	providerId: string,
	modelId: string,
): ModelSlot[] {
	const slots: ModelSlot[] = []
	for (const slot of ['fast', 'main', 'writing', 'visual', 'image'] as const) {
		const ref = config.assignments[slot]
		if (ref && ref.providerId === providerId && ref.modelId === modelId) {
			slots.push(slot)
		}
	}
	return slots
}

export function countConfiguredSlots(config: MaskedConfig): number {
	let count = 0
	for (const slot of ['fast', 'main', 'writing', 'visual', 'image'] as const) {
		if (findAssignedModel(config, slot)) {
			count++
		} else if (config.models[slot].model.trim()) {
			count++
		}
	}
	return count
}

const formats = [
	['openai-completions', msg('OpenAI 兼容')],
	['openai-responses', 'OpenAI Responses'],
	['anthropic-messages', msg('Anthropic 格式')],
] as const

export const formatLabel = (format: string) => {
	const hit = formats.find(([name]) => name === format)?.[1]
	return hit ? t(hit) : t('未知格式')
}

/** 接入点格式下拉选项（welcome 与设置共用） */
export const formatOptions = formats

// 带思考量的槽位仍依赖槽位分配，只有直接绑定的文本模型可独立用于创作。
export function hasWorkingTextModel(
	value: CommandOutput<'config.get'> | undefined,
) {
	if (!value || !('models' in value)) return false
	const assigned = (['fast', 'main', 'writing', 'visual'] as const).some(
		(slot) => {
			const ref = value.assignments?.[slot]
			return Boolean(ref?.providerId && ref?.modelId)
		},
	)
	if (assigned) return true
	const roleBound = Object.values(value.production?.roleModels ?? {}).some(
		(binding) =>
			typeof binding === 'object' &&
			'providerId' in binding &&
			Boolean(binding.providerId && binding.modelId),
	)
	if (roleBound) return true
	return (['main', 'fast', 'writing', 'visual'] as const).some((slot) => {
		const entry = value.models?.[slot]
		return Boolean(entry?.model && entry?.apiKeyMasked)
	})
}
