import {
	createCipheriv,
	createDecipheriv,
	randomBytes,
	randomUUID,
} from 'node:crypto'
import { constants } from 'node:fs'
import {
	copyFile,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { withTextSlot } from '../usage/text-slots'
import {
	apiKeyMasked,
	type Config,
	type ConfigError,
	type ConfigErrorReason,
	type ConfigUpdate,
	configUpdateSchema,
	type MaskedConfig,
	type ModelAssignments,
	type ModelProvider,
	type ModelRef,
	type ProductionRole,
	type ProductionSettings,
	privateConfigSchema,
	roleModelDefaults,
	type TextSlot,
} from './schema'

export {
	apiKeyMasked,
	type ConfigError,
	type ConfigErrorReason,
	type ConfigUpdate,
	configErrorReasons,
	configErrorSchema,
	configUpdateSchema,
	type MaskedConfig,
	type MaskedModelProvider,
	type ModelAssignments,
	type ModelProvider,
	type ModelRef,
	type ModelSlot,
	maskedConfigSchema,
	type ProviderModel,
	type TextSlot,
} from './schema'

const encryptionKey = Buffer.from(
	'df846708a87a482a44b97ed9fd8391e212d2995862fa4447fdbd9b9001ab99058',
	'hex',
)

const configValidator = compile(privateConfigSchema)
const updateValidator = compile(configUpdateSchema)

const defaultProduction: ProductionSettings = {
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

function validWriter({ writer }: ProductionSettings) {
	const ids = new Set(writer.presets.map(({ id }) => id))
	return ids.size === writer.presets.length && ids.has(writer.defaultPresetId)
}

function validProviders(providers: ModelProvider[]) {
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

function findProviderModel(
	providers: ModelProvider[] | undefined,
	ref: ModelRef | null | undefined,
) {
	if (!providers || !ref) return undefined
	const provider = providers.find(({ id }) => id === ref.providerId)
	const model = provider?.models.find(({ id }) => id === ref.modelId)
	return provider && model ? { provider, model } : undefined
}

function pruneAssignments(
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

function textModel(config: Config, slot: TextSlot): ResolvedTextModel {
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

function imageModel(config: Config): Config['models']['image'] {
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
		}
	}
	return config.models.image
}

function defaultConfig(): Config {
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

function encrypt(apiKey: string): string {
	if (!apiKey) return ''
	const nonce = randomBytes(12)
	const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce)
	const ciphertext = Buffer.concat([
		cipher.update(apiKey, 'utf8'),
		cipher.final(),
	])
	return `v1:${nonce.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`
}

function decrypt(sealed: string): string {
	if (!sealed) return ''
	if (!/^v1:[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2})+$/.test(sealed)) {
		throw new Error('Invalid encrypted API key')
	}
	const [, nonce, tag, ciphertext] = sealed.split(':')
	const decipher = createDecipheriv(
		'aes-256-gcm',
		encryptionKey,
		Buffer.from(nonce, 'hex'),
	)
	decipher.setAuthTag(Buffer.from(tag, 'hex'))
	return Buffer.concat([
		decipher.update(Buffer.from(ciphertext, 'hex')),
		decipher.final(),
	]).toString('utf8')
}

function mapKeys(config: Config, transform: (key: string) => string): Config {
	const { fast, main, writing, visual, image } = config.models
	return {
		...config,
		...(config.providers
			? {
					providers: config.providers.map((provider) => ({
						...provider,
						apiKey: transform(provider.apiKey),
					})),
				}
			: {}),
		models: {
			fast: { ...fast, apiKey: transform(fast.apiKey) },
			main: { ...main, apiKey: transform(main.apiKey) },
			writing: { ...writing, apiKey: transform(writing.apiKey) },
			visual: { ...visual, apiKey: transform(visual.apiKey) },
			image: { ...image, apiKey: transform(image.apiKey) },
		},
	}
}

function maskModel<T extends { apiKey: string }>({ apiKey, ...rest }: T) {
	return { ...rest, apiKeyMasked: apiKey ? apiKeyMasked : '' } as const
}

function mask(config: Config): MaskedConfig {
	const {
		models: { fast, main, writing, visual, image },
		providers,
		assignments,
		...app
	} = config
	return {
		...app,
		providers: (providers ?? []).map(maskModel),
		assignments: assignments ?? {},
		production: app.production ?? defaultProduction,
		models: {
			fast: maskModel(fast),
			main: maskModel(main),
			writing: maskModel(writing),
			visual: maskModel(visual),
			image: maskModel(image),
		},
	}
}

function updateModel<T extends { apiKey: string }>(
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

function updateProviders(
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

const compatProviderNames: Record<string, string> = {
	openai: 'OpenAI',
	deepseek: 'DeepSeek',
	qwen: '通义千问',
	zhipu: '智谱',
	openrouter: 'OpenRouter',
	'anthropic-compat': 'Anthropic',
}

function guessProviderName(compat: string, baseUrl: string, fallback: string) {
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

function isFsError(error: unknown, code: string) {
	return error instanceof Error && 'code' in error && error.code === code
}

/**
 * The config store handle returned by `createConfigStore`: read/update/reset
 * the user config plus per-slot and per-role model resolution. Named here at
 * the owning module so consumers stop spelling `ReturnType<typeof …>`.
 */
export type ConfigStore = ReturnType<typeof createConfigStore>

export function createConfigStore(userData: string) {
	const path = join(userData, 'config.json')
	let writes: Promise<unknown> = Promise.resolve()

	function configError(reason: ConfigErrorReason): ConfigError {
		return { configError: { path, reason } }
	}

	async function read(): Promise<Config | ConfigError> {
		let content: string
		try {
			content = await readFile(path, 'utf8')
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return defaultConfig()
			return configError('unreadable')
		}
		let input: unknown
		try {
			input = JSON.parse(content)
		} catch {
			return configError('invalid_json')
		}
		if (
			!configValidator.check(input) ||
			(input.production && !validWriter(input.production)) ||
			(input.providers && !validProviders(input.providers))
		)
			return configError('invalid_fields')
		try {
			return mapKeys(input, decrypt)
		} catch {
			return configError('decrypt_failed')
		}
	}

	function requireConfig(result: Config | ConfigError): Config {
		if ('configError' in result) {
			const { path: configPath, reason } = result.configError
			const detail: Record<ConfigErrorReason, string> = {
				unreadable: 'config file could not be read',
				invalid_json: 'config file is not valid JSON',
				invalid_fields: 'config fields are invalid',
				decrypt_failed: 'config secrets could not be decrypted',
			}
			throw {
				code: 'invalid_config',
				message: `${detail[reason] ?? 'config file is broken'}: ${configPath}`,
			}
		}
		return result
	}

	async function write(config: Config) {
		const temporary = `${path}.tmp-${randomUUID()}`
		await mkdir(userData, { recursive: true })
		try {
			const json = JSON.stringify(mapKeys(config, encrypt), null, 2)
			await writeFile(temporary, `${json}\n`, {
				flag: 'wx',
				mode: 0o600,
				flush: true,
			})
			await rename(temporary, path)
		} finally {
			await rm(temporary, { force: true })
		}
	}

	function serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = writes.then(operation)
		writes = result.catch(() => {})
		return result
	}

	async function backUpBrokenConfig() {
		for (let timestamp = Date.now(); ; timestamp++) {
			try {
				await copyFile(
					path,
					`${path}.bak-${timestamp}`,
					constants.COPYFILE_EXCL,
				)
				return
			} catch (error) {
				if (!isFsError(error, 'EEXIST')) throw error
			}
		}
	}

	return {
		async get(): Promise<MaskedConfig | ConfigError> {
			const config = await read()
			return 'configError' in config ? config : mask(config)
		},
		update(patch: ConfigUpdate): Promise<MaskedConfig> {
			return serialize(async () => {
				const current = requireConfig(await read())
				if (!updateValidator.check(patch)) {
					throw { code: 'invalid_config', message: '配置更新字段无效' }
				}
				const { models, production, providers, assignments, ...app } = patch
				const currentProduction = current.production ?? defaultProduction
				const nextProviders = providers
					? updateProviders(current.providers, providers)
					: current.providers
				const mergedAssignments = assignments
					? { ...(current.assignments ?? {}), ...assignments }
					: current.assignments
				const nextAssignments =
					providers !== undefined || assignments !== undefined
						? pruneAssignments(nextProviders ?? [], mergedAssignments)
						: current.assignments
				const next: Config = {
					...current,
					...app,
					...(nextProviders !== undefined ? { providers: nextProviders } : {}),
					...(nextAssignments !== undefined
						? { assignments: nextAssignments }
						: {}),
					...(production && {
						production: {
							roleModels: {
								...currentProduction.roleModels,
								...production.roleModels,
							},
							writer: production.writer ?? currentProduction.writer,
							textConcurrency:
								production.textConcurrency ?? currentProduction.textConcurrency,
						},
					}),
					models: {
						fast: updateModel(current.models.fast, models?.fast),
						main: updateModel(current.models.main, models?.main),
						writing: updateModel(current.models.writing, models?.writing),
						visual: updateModel(current.models.visual, models?.visual),
						image: updateModel(current.models.image, models?.image),
					},
				}
				if (
					!configValidator.check(next) ||
					(next.production && !validWriter(next.production)) ||
					(next.providers && !validProviders(next.providers))
				) {
					throw { code: 'invalid_config', message: '配置更新字段无效' }
				}
				await write(next)
				return mask(next)
			})
		},
		reset(): Promise<MaskedConfig> {
			return serialize(async () => {
				if ('configError' in (await read())) await backUpBrokenConfig()
				const config = defaultConfig()
				await write(config)
				return mask(config)
			})
		},
		async resolveTextModel(slot: TextSlot): Promise<ResolvedTextModel> {
			return textModel(requireConfig(await read()), slot)
		},
		async resolveRoleModel(role: ProductionRole): Promise<ResolvedTextModel> {
			const config = requireConfig(await read())
			return textModel(
				config,
				config.production?.roleModels[role] ?? roleModelDefaults[role],
			)
		},
		async resolveWriterPreset(presetId?: string) {
			const { writer } =
				requireConfig(await read()).production ?? defaultProduction
			return (
				writer.presets.find(({ id }) => id === presetId) ??
				writer.presets.find(({ id }) => id === writer.defaultPresetId) ??
				defaultProduction.writer.presets[0]
			)
		},
		async resolveTextConcurrency(): Promise<number> {
			const { production } = requireConfig(await read())
			return production?.textConcurrency ?? 6
		},
		async resolveImageModel(): Promise<Config['models']['image']> {
			return imageModel(requireConfig(await read()))
		},
		async resolveProvider(providerId: string): Promise<ModelProvider> {
			const config = requireConfig(await read())
			const provider = config.providers?.find(({ id }) => id === providerId)
			if (!provider)
				throw { code: 'invalid_config', message: '找不到指定的供应商' }
			return provider
		},
		async resolveProviderModel(providerId: string, modelId: string) {
			const config = requireConfig(await read())
			const hit = findProviderModel(config.providers, { providerId, modelId })
			if (!hit)
				throw { code: 'invalid_config', message: '找不到指定的供应商或模型' }
			if (hit.model.kind === 'image') {
				return {
					kind: 'image' as const,
					connection: {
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
					},
				}
			}
			return {
				kind: 'text' as const,
				vision: Boolean(hit.model.vision),
				connection: {
					format: hit.provider.format,
					compat: hit.provider.compat,
					baseUrl: hit.provider.baseUrl,
					apiKey: hit.provider.apiKey,
					model: hit.model.name,
					contextWindow: hit.model.contextWindow ?? null,
					...(hit.model.maxOutputTokens !== undefined
						? { maxOutputTokens: hit.model.maxOutputTokens }
						: {}),
				},
			}
		},
		migrateLegacyProviders(): Promise<MaskedConfig> {
			return serialize(async () => {
				const current = requireConfig(await read())
				const providers: ModelProvider[] = structuredClone(
					current.providers ?? [],
				)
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
				return mask(next)
			})
		},
	}
}
