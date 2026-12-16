import {
	apiKeyMasked,
	type Config,
	type MaskedConfig,
	type ModelProvider,
} from '../contract/config-schema'
import { defaultProduction } from './resolve'

export type SecretStorageState = { protected: boolean }

export function maskModel<T extends { apiKey: string }>({
	apiKey,
	...rest
}: T) {
	return { ...rest, apiKeyMasked: apiKey ? apiKeyMasked : '' } as const
}

export function mask(
	config: Config,
	secretStorage: SecretStorageState,
): MaskedConfig {
	const {
		models: { fast, main, writing, visual, image },
		providers,
		assignments,
		...app
	} = config
	return {
		...app,
		providers: (providers ?? []).map((provider) => ({
			...maskModel(provider),
			apiKeyLength: provider.apiKey.length,
		})),
		assignments: assignments ?? {},
		production: app.production ?? defaultProduction,
		models: {
			fast: maskModel(fast),
			main: maskModel(main),
			writing: maskModel(writing),
			visual: maskModel(visual),
			image: maskModel(image),
		},
		secretStorage,
	}
}

export function updateModel<T extends { apiKey: string }>(
	model: T,
	patch?: Partial<T>,
): T {
	const key = patch?.apiKey
	return {
		...model,
		...patch,
		apiKey: !key || key === apiKeyMasked ? model.apiKey : key,
	}
}

export function updateProviders(
	current: ModelProvider[] | undefined,
	next: ModelProvider[],
): ModelProvider[] {
	const existing = new Map(
		(current ?? []).map((provider) => [provider.id, provider]),
	)
	return next.map((provider) => {
		const previous = existing.get(provider.id)
		const key = provider.apiKey
		return {
			...provider,
			name: provider.name.trim(),
			baseUrl: provider.baseUrl.trim(),
			apiKey: !key || key === apiKeyMasked ? (previous?.apiKey ?? '') : key,
			models: provider.models.map((model) => ({
				...model,
				name: model.name.trim(),
				...(model.label !== undefined
					? { label: model.label.trim() || undefined }
					: {}),
			})),
		}
	})
}
