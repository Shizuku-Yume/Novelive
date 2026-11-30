import { randomUUID } from 'node:crypto'
import { pruneAssignments, textModel } from './resolve'
import type {
	Config,
	ConfigError,
	MaskedConfig,
	ModelAssignments,
	ModelProvider,
} from './schema'
import type { SecretStorageState } from './views'
import { mask } from './views'

export const compatProviderNames: Record<string, string> = {
	openai: 'OpenAI',
	deepseek: 'DeepSeek',
	qwen: '通义千问',
	zhipu: '智谱',
	openrouter: 'OpenRouter',
	'anthropic-compat': 'Anthropic',
}

export function guessProviderName(
	compat: string,
	baseUrl: string,
	fallback: string,
) {
	if (compat !== 'auto' && compatProviderNames[compat]) {
		return compatProviderNames[compat]
	}
	try {
		const host = new URL(baseUrl).hostname
		if (host) return host
	} catch {
		// ignore invalid URL
	}
	return fallback
}

/**
 * Body of the config store's `migrateLegacyProviders` method, extracted from
 * the store closure: every closure value it used (`requireConfig`,
 * `readUnlocked`, `write`, `secretStorage`) arrives through `deps`, unchanged.
 */
export async function migrateLegacyProviders(deps: {
	requireConfig: (result: Config | ConfigError) => Config
	readUnlocked: () => Promise<Config | ConfigError>
	write: (config: Config) => Promise<void>
	secretStorage: SecretStorageState
}): Promise<MaskedConfig> {
	const { requireConfig, readUnlocked, write, secretStorage } = deps
	const current = requireConfig(await readUnlocked())
	const providers: ModelProvider[] = structuredClone(current.providers ?? [])
	const assignments: ModelAssignments = { ...(current.assignments ?? {}) }
	const findOrCreateProvider = (spec: {
		format: ModelProvider['format']
		compat: ModelProvider['compat']
		baseUrl: string
		apiKey: string
		fallbackName: string
		matchUrlKeyOnly?: boolean
	}) => {
		const baseUrl = spec.baseUrl.trim()
		const existing = providers.find((item) =>
			spec.matchUrlKeyOnly
				? item.baseUrl.trim() === baseUrl && item.apiKey === spec.apiKey
				: item.format === spec.format &&
					item.compat === spec.compat &&
					item.baseUrl.trim() === baseUrl &&
					item.apiKey === spec.apiKey,
		)
		if (existing) return existing
		const created: ModelProvider = {
			id: randomUUID(),
			name: guessProviderName(spec.compat, baseUrl, spec.fallbackName),
			format: spec.format,
			compat: spec.compat,
			baseUrl,
			apiKey: spec.apiKey,
			models: [],
		}
		providers.push(created)
		return created
	}
	for (const slot of ['fast', 'main', 'writing', 'visual'] as const) {
		if (assignments[slot]) continue
		const resolved = textModel(
			{ ...current, providers: undefined, assignments: undefined },
			slot,
		)
		const modelName = resolved.model.trim()
		if (!modelName) continue
		const provider = findOrCreateProvider({
			format: resolved.format,
			compat: resolved.compat,
			baseUrl: resolved.baseUrl,
			apiKey: resolved.apiKey,
			fallbackName: '默认供应商',
		})
		let entry = provider.models.find(
			(item) => item.kind === 'text' && item.name === modelName,
		)
		if (!entry) {
			entry = {
				id: randomUUID(),
				name: modelName,
				kind: 'text',
				...(slot === 'visual' ? { vision: true } : {}),
				contextWindow: resolved.contextWindow,
				...(resolved.maxOutputTokens !== undefined
					? { maxOutputTokens: resolved.maxOutputTokens }
					: {}),
			}
			provider.models.push(entry)
		} else if (slot === 'visual') {
			entry.vision = true
		}
		assignments[slot] = { providerId: provider.id, modelId: entry.id }
	}
	if (!assignments.image && current.models.image.model.trim()) {
		const img = current.models.image
		const provider = findOrCreateProvider({
			format: 'openai-completions',
			compat: 'auto',
			baseUrl: img.baseUrl,
			apiKey: img.apiKey,
			fallbackName: '图片供应商',
			matchUrlKeyOnly: true,
		})
		const modelName = img.model.trim()
		let entry = provider.models.find(
			(item) => item.kind === 'image' && item.name === modelName,
		)
		if (!entry) {
			entry = {
				id: randomUUID(),
				name: modelName,
				kind: 'image',
				quality: img.quality,
				nativeMaxEdge: img.nativeMaxEdge,
			}
			provider.models.push(entry)
		}
		assignments.image = { providerId: provider.id, modelId: entry.id }
	}
	const next: Config = {
		...current,
		providers,
		assignments: pruneAssignments(providers, assignments),
	}
	await write(next)
	return mask(next, secretStorage)
}
