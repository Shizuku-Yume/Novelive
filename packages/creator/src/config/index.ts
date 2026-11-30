import { randomUUID } from 'node:crypto'
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { withTextSlot } from '../usage/text-slots'
import type { ConfigCipher } from './cipher'
import { isLegacySealed, openLegacy } from './legacy-secrets'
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

export { type ConfigCipher, createAesGcmCipher } from './cipher'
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
	secretStorageSchema,
	type TextSlot,
} from './schema'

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

function requireVisionForRole(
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
			...(hit.model.family !== undefined ? { family: hit.model.family } : {}),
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

function collectKeys(
	config: Config,
	each: (apiKey: string, set: (next: string) => void) => void,
): Config {
	let changed = false
	const replace = <T extends { apiKey: string }>(model: T): T => {
		const copy = { ...model }
		each(model.apiKey, (sealed) => {
			changed = true
			copy.apiKey = sealed
		})
		return copy
	}
	const next = {
		...config,
		...(config.providers ? { providers: config.providers.map(replace) } : {}),
		models: {
			fast: replace(config.models.fast),
			main: replace(config.models.main),
			writing: replace(config.models.writing),
			visual: replace(config.models.visual),
			image: replace(config.models.image),
		},
	}
	return changed ? next : config
}

function mapKeys(config: Config, transform: (key: string) => string): Config {
	return collectKeys(config, (apiKey, set) => set(transform(apiKey)))
}

/**
 * One-time migration: every legacy-format (`v1:`, hardcoded-key) ciphertext
 * is decrypted with the retired key and re-sealed with the injected cipher.
 * Empty values stay empty; already-`v2:` values are verified to open with the
 * current key (throwing otherwise, so a wrong data key still surfaces as
 * `decrypt_failed` even when legacy values are present). When `redact` is
 * given, legacy ciphertext the retired key can no longer open (bit rot) is
 * replaced with the redaction string instead of throwing — used for backup
 * files, where wiping the irrecoverable secret beats deleting the creator's
 * only recovery copy of everything else in the file.
 */
function migrateKeys(
	config: Config,
	cipher: ConfigCipher,
	redact?: string,
): Config {
	return collectKeys(config, (apiKey, set) => {
		if (!apiKey) return
		if (isLegacySealed(apiKey)) {
			try {
				set(cipher.seal(openLegacy(apiKey)))
			} catch (error) {
				if (redact === undefined) throw error
				set(redact)
			}
			return
		}
		cipher.open(apiKey)
	})
}

/**
 * True when any secret in the file content is still legacy-format ciphertext.
 * Scans every string value rather than just known fields so corrupted or
 * partially-written files are still classified correctly.
 */
function fileContainsLegacySecrets(content: string): boolean {
	for (const match of content.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
		let value: string
		try {
			value = JSON.parse(`"${match[1]}"`)
		} catch {
			continue
		}
		if (typeof value === 'string' && isLegacySealed(value)) return true
	}
	return false
}

function maskModel<T extends { apiKey: string }>({ apiKey, ...rest }: T) {
	return { ...rest, apiKeyMasked: apiKey ? apiKeyMasked : '' } as const
}

function mask(config: Config, secretStorage: SecretStorageState): MaskedConfig {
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
		secretStorage,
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

export type SecretStorageState = { protected: boolean }

export function createConfigStore(
	userData: string,
	cipher: ConfigCipher,
	keychainAvailable: boolean,
) {
	const secretStorage: SecretStorageState = { protected: keychainAvailable }
	const path = join(userData, 'config.json')
	let writes: Promise<unknown> = Promise.resolve()

	function configError(reason: ConfigErrorReason): ConfigError {
		return { configError: { path, reason } }
	}

	/**
	 * Loads and decrypts the config file without joining the write chain.
	 * Never call this outside a `serialize` operation: the legacy-migration
	 * rewrite inside must not interleave with a concurrent update.
	 */
	async function readUnlocked(): Promise<Config | ConfigError> {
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
		// Only genuine decrypt failures — a wrong data key, tampered ciphertext,
		// legacy values the retired key cannot open — may become `decrypt_failed`.
		// IO errors in the migration write-back or backup rewrite below must
		// propagate as-is: misreporting a full disk or a permission failure as
		// `decrypt_failed` would tell the creator to re-enter API keys and, worse,
		// let reset() treat the healthy config as broken and overwrite it.
		let migrated: Config
		let decrypted: Config
		try {
			migrated = migrateKeys(input, cipher)
			decrypted = mapKeys(migrated, (apiKey) =>
				apiKey ? cipher.open(apiKey) : '',
			)
		} catch {
			return configError('decrypt_failed')
		}
		// One-time migration: legacy ciphertext in the config is re-sealed
		// and written back atomically; every backup file is rewritten too
		// (undecryptable legacy secrets redacted — see migrateBackups), so
		// no legacy `v1:` ciphertext survives anywhere in the data directory.
		// A crashed migration is retried on the next read.
		if (migrated !== input) await write(decrypted)
		if (migrated !== input || (await backupsContainLegacySecrets()))
			await migrateBackups()
		return decrypted
	}

	function read(): Promise<Config | ConfigError> {
		return serialize(readUnlocked)
	}

	async function backupEntries(): Promise<string[]> {
		try {
			return (await readdir(userData)).filter((entry) =>
				entry.startsWith('config.json.bak-'),
			)
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return []
			throw error
		}
	}

	async function backupsContainLegacySecrets(): Promise<boolean> {
		for (const entry of await backupEntries()) {
			try {
				if (
					fileContainsLegacySecrets(
						await readFile(join(userData, entry), 'utf8'),
					)
				)
					return true
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
			}
		}
		return false
	}

	async function migrateBackups() {
		for (const entry of await backupEntries()) {
			const backupPath = join(userData, entry)
			let content: string
			try {
				content = await readFile(backupPath, 'utf8')
			} catch (error) {
				if (isFsError(error, 'ENOENT')) continue
				throw error
			}
			if (!fileContainsLegacySecrets(content)) continue
			let backup: unknown
			try {
				backup = JSON.parse(content)
			} catch {
				backup = undefined
			}
			// Decision (spec §7 — after migration no legacy ciphertext remains):
			// backups are never silently deleted. A backup is the creator's only
			// recovery copy of a broken config, so undecryptable legacy ciphertext
			// (bit rot — the retired key can no longer open it) is blanked in
			// place and everything else in the file is kept; wiping a secret
			// that is already cryptographically unrecoverable loses nothing.
			// Files too corrupted to rewrite safely — unparseable JSON, failing
			// the config schema, or holding `v2:` ciphertext a wrong data key
			// cannot open — are neutralized instead: rewritten to a redaction
			// placeholder rather than deleted, so no legacy ciphertext survives
			// anywhere in the data directory while the incident still leaves a
			// visible trace instead of silent data loss.
			let migrated: string | undefined
			if (configValidator.check(backup)) {
				try {
					// Reuse the config migration: legacy values are opened with the
					// retired key and re-sealed; already-`v2:` values are verified
					// against the current cipher and kept, so a backup written
					// mid-migration (crash window) still migrates instead of being
					// dropped. Legacy ciphertext the retired key cannot open is
					// redacted rather than fatal.
					migrated = `${JSON.stringify(migrateKeys(backup, cipher, ''), null, 2)}\n`
				} catch {
					migrated = undefined
				}
			}
			migrated ??= `${JSON.stringify({
				redacted:
					'unrecoverable legacy config backup redacted during secret migration',
			})}\n`
			const temporary = `${backupPath}.tmp-${randomUUID()}`
			try {
				await writeFile(temporary, migrated, {
					flag: 'wx',
					mode: 0o600,
					flush: true,
				})
				await rename(temporary, backupPath)
			} finally {
				await rm(temporary, { force: true })
			}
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
			const json = JSON.stringify(
				mapKeys(config, (apiKey) => (apiKey ? cipher.seal(apiKey) : '')),
				null,
				2,
			)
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

	/**
	 * Preserves the exact bytes of the broken config next to it before reset
	 * overwrites the file. Written from the captured buffer rather than
	 * copied off disk so the backup is the byte-for-byte original even when
	 * the live file has already been rewritten by the legacy migration.
	 */
	async function backUpBrokenConfig(original: Buffer) {
		for (let timestamp = Date.now(); ; timestamp++) {
			const backupPath = `${path}.bak-${timestamp}`
			try {
				await writeFile(backupPath, original, {
					flag: 'wx',
					mode: 0o600,
					flush: true,
				})
				return
			} catch (error) {
				if (!isFsError(error, 'EEXIST')) throw error
			}
		}
	}

	return {
		/**
		 * Whether the OS keychain protects the data key (`protected: false`
		 * means secrets are only obfuscated) — surfaced to the settings page so
		 * it can warn creators on Linux systems without a secret service.
		 */
		secretStorage,
		async get(): Promise<MaskedConfig | ConfigError> {
			const config = await read()
			return 'configError' in config ? config : mask(config, secretStorage)
		},
		update(patch: ConfigUpdate): Promise<MaskedConfig> {
			return serialize(async () => {
				const current = requireConfig(await readUnlocked())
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
				return mask(next, secretStorage)
			})
		},
		reset(): Promise<MaskedConfig> {
			return serialize(async () => {
				// Capture the original bytes before reading: readUnlocked can
				// rewrite config.json (the legacy-migration write-back) and still
				// surface a configError afterwards when the backup migration
				// throws, and the backup must be the byte-for-byte file the
				// creator actually had — it is their only recovery copy of the
				// broken config.
				let original: Buffer | undefined
				try {
					original = await readFile(path)
				} catch (error) {
					if (!isFsError(error, 'ENOENT')) throw error
				}
				let broken: boolean
				try {
					broken = 'configError' in (await readUnlocked())
				} catch {
					// readUnlocked only throws raw IO errors here — its own
					// classification maps every config-content problem onto
					// ConfigError. An IO failure (a crashed migration write, a full
					// disk, a permissions problem) says nothing about the health of
					// the config itself: reset is 'restore defaults' and must go
					// ahead rather than fail the one recovery operation a creator
					// has when migration IO is broken. The file is not a confirmed-
					// broken config either, so it earns no .bak backup.
					broken = false
				}
				if (broken && original !== undefined) await backUpBrokenConfig(original)
				const config = defaultConfig()
				await write(config)
				return mask(config, secretStorage)
			})
		},
		async resolveTextModel(slot: TextSlot): Promise<ResolvedTextModel> {
			const config = requireConfig(await read())
			return requireVisionForRole(slot, config, slot, textModel(config, slot))
		},
		async resolveRoleModel(role: ProductionRole): Promise<ResolvedTextModel> {
			const config = requireConfig(await read())
			const slot =
				config.production?.roleModels[role] ?? roleModelDefaults[role]
			return requireVisionForRole(role, config, slot, textModel(config, slot))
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
						...(hit.model.family !== undefined
							? { family: hit.model.family }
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
				const current = requireConfig(await readUnlocked())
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
							...(img.family !== undefined ? { family: img.family } : {}),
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
			})
		},
	}
}
