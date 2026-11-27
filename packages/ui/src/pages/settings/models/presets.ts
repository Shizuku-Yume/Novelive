import type {
	MaskedConfig,
	MaskedModelProvider,
	ModelProvider,
	ModelSlot,
	ProviderModel,
	TextSlot,
} from '@novelive/creator/contract'
import { msg } from '../../../i18n'

export const defaultContextWindow = 256_000
export const defaultImageQuality: MaskedConfig['models']['image']['quality'] =
	'high'
export const defaultImageMaxEdge: MaskedConfig['models']['image']['nativeMaxEdge'] = 1536

export const coreSlotLabels: Record<ModelSlot, string> = {
	fast: msg('快速模型'),
	main: msg('主模型'),
	writing: msg('写作模型'),
	visual: msg('视觉模型'),
	image: msg('图片模型'),
}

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
	const { apiKeyMasked, ...rest } = provider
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

export function isLikelyImageModel(modelId: string): boolean {
	return /(?:^|[-_/.])(gpt-image|dall-e|imagen|flux|seedream|midjourney|ideogram|sdxl|stable-diffusion|recraft|kolors|cogview|wanx)|-image(?:$|[-_.])/i.test(
		modelId,
	)
}

export function isLikelyVisionModel(modelId: string): boolean {
	return /(?:gpt-4o|gpt-4\.1|gpt-5|o1|o3|o4|claude-3|claude-(?:sonnet|opus|haiku)-|gemini-|qwen.*vl|glm-4v|glm-4\.5v|pixtral|llava|vision)/i.test(
		modelId,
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

export async function resolveTextContextWindow(
	model: string,
	format: ModelProvider['format'],
): Promise<number> {
	try {
		const suggested = await window.novelive.call('model.suggestContextWindow', {
			model: model.trim(),
			format,
			compat: 'auto',
		}).promise
		if (suggested !== null) return suggested
	} catch {
		// Fall back to safe default when catalog lookup fails.
	}
	return defaultContextWindow
}
