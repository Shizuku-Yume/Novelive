import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	type Config,
	type ConfigError,
	type ConfigErrorReason,
	type ConfigUpdate,
	configUpdateSchema,
	type MaskedConfig,
	type ModelProvider,
	type ProductionRole,
	privateConfigSchema,
	type TextSlot,
	type WriterSettings,
} from '../contract/config-schema'
import { crewRoles } from '../contract/refs'
import type { WriterCatalog } from '../contract/writer'
import { isFsError } from '../fs-error'
import { EMBEDDED_ROLE_PROMPTS, providerTextConnection } from '../infra/config'
import { usageRoles } from '../infra/usage'
import { type ConfigCipher, isDecryptError } from './cipher'
import { computePreflight } from './preflight-compute'
import { migrateLegacyProviders as migrateLegacyProvidersBody } from './providers'
import {
	defaultConfig,
	defaultProduction,
	dropLegacyWriterSampling,
	findProviderModel,
	imageModel,
	providerImageConnection,
	pruneAssignments,
	pruneRoleModels,
	requireVisionForRole,
	resolveRoleBinding,
	resolveSlotBinding,
	validProviders,
	validWriter,
} from './resolve'
import { mapKeys, migrateKeys } from './secrets'
import {
	backUpBrokenConfig,
	backupsContainLegacySecrets,
	migrateBackups,
	writeConfigFile,
} from './storage'
import {
	mask,
	type SecretStorageState,
	updateModel,
	updateProviders,
} from './views'

const configValidator = compile(privateConfigSchema)
const updateValidator = compile(configUpdateSchema)

function isValidStoredConfig(input: unknown): input is Config {
	const production = (input as Config | null)?.production
	dropLegacyWriterSampling(production?.writer)
	const presets = production?.writerCatalog?.presets
	if (Array.isArray(presets))
		for (const preset of presets)
			dropLegacyWriterSampling(preset?.writerSettings)
	return (
		configValidator.check(input) &&
		(!input.production || validWriter(input.production)) &&
		(!input.providers || validProviders(input.providers))
	)
}

/**
 * The config store handle returned by `createConfigStore`: read/update/reset
 * the user config plus per-slot and per-role model resolution. Named here at
 * the owning module so consumers stop spelling `ReturnType<typeof …>`.
 */
export type ConfigStore = ReturnType<typeof createConfigStore>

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
			if (isFsError(error, 'ENOENT')) {
				const seeded = defaultConfig()
				const documents = process.env.NL_DOCUMENTS_DIR
				if (documents) seeded.projectDir = join(documents, 'Novelive')
				return seeded
			}
			return configError('unreadable')
		}
		let input: unknown
		try {
			input = JSON.parse(content)
		} catch (error) {
			if (error instanceof SyntaxError) return configError('invalid_json')
			throw error
		}
		let updatedPrompts = false
		if (content.includes('"promptAddition"')) {
			const roles = (
				input as {
					production?: {
						roleSettings?: Record<
							string,
							{ promptAddition?: string; systemPrompt?: string }
						>
					}
				} | null
			)?.production?.roleSettings
			for (const role of crewRoles) {
				const pref = roles?.[role]
				if (typeof pref?.promptAddition !== 'string') continue
				if (pref.promptAddition)
					pref.systemPrompt ??= `${EMBEDDED_ROLE_PROMPTS[role]}\n\n${pref.promptAddition}`
				delete pref.promptAddition
				updatedPrompts = true
			}
		}
		if (!isValidStoredConfig(input)) return configError('invalid_fields')
		let migrated: Config
		let decrypted: Config
		try {
			migrated = migrateKeys(input, cipher)
			decrypted = mapKeys(migrated, (apiKey) =>
				apiKey ? cipher.open(apiKey) : '',
			)
		} catch (error) {
			if (isDecryptError(error)) return configError('decrypt_failed')
			throw error
		}
		if (migrated !== input || updatedPrompts) await write(decrypted)
		if (migrated !== input || (await backupsContainLegacySecrets(userData)))
			await migrateBackups(userData, cipher, isValidStoredConfig)
		return decrypted
	}

	function read(): Promise<Config | ConfigError> {
		return serialize(readUnlocked)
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

	function write(config: Config) {
		return writeConfigFile(userData, path, config, cipher)
	}

	function serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = writes.then(operation)
		// Keep the chain alive past a failed operation: the failure itself is
		// delivered to the operation's own caller through `result`; the chain
		// link only needs a settled value so a later operation can still run.
		writes = result.catch((error: unknown) => {
			// The error itself reaches the operation's caller through `result`;
			// this chain-keeping branch only logs so the rejection is never silent.
			console.error('config store operation failed', error)
		})
		return result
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
		saveWorkflowPreset(
			name: string,
			steps: import('../contract/settings').WorkflowStepDto[],
		) {
			return serialize(async () => {
				const current = requireConfig(await readUnlocked())
				const workflowPresets = [
					...(current.workflowPresets ?? []).filter((p) => p.name !== name),
					{ name, steps },
				]
				await write({ ...current, workflowPresets })
			})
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
				const nextProduction =
					production ||
					((providers !== undefined || assignments !== undefined) &&
						current.production)
						? {
								...currentProduction,
								roleFastModels: pruneRoleModels(
									nextProviders ?? [],
									{
										...currentProduction.roleFastModels,
										...production?.roleFastModels,
									},
									nextAssignments,
								),
								roleSettings: {
									...currentProduction.roleSettings,
									...Object.fromEntries(
										Object.entries(production?.roleSettings ?? {}).map(
											([role, patch]) => {
												const prev =
													currentProduction.roleSettings?.[
														role as keyof typeof currentProduction.roleSettings
													]
												return [
													role,
													{
														...prev,
														...patch,
														systemPrompt:
															patch?.systemPrompt === ''
																? undefined
																: (patch?.systemPrompt ?? prev?.systemPrompt),
														toolPermissions: {
															...prev?.toolPermissions,
															...patch?.toolPermissions,
														},
													},
												]
											},
										),
									),
								},
								roleModels: pruneRoleModels(
									nextProviders ?? [],
									{
										...currentProduction.roleModels,
										...production?.roleModels,
									},
									nextAssignments,
								),
								writer: production?.writer ?? currentProduction.writer,
								textConcurrency:
									production?.textConcurrency ??
									currentProduction.textConcurrency,
							}
						: current.production
				const next: Config = {
					...current,
					...app,
					...(app.creationDefaults
						? {
								creationDefaults: {
									...current.creationDefaults,
									...app.creationDefaults,
								},
							}
						: {}),
					...(app.playerDefaults
						? {
								playerDefaults: {
									...current.playerDefaults,
									...app.playerDefaults,
								},
							}
						: {}),
					...(app.notifications
						? {
								notifications: {
									...current.notifications,
									...app.notifications,
								},
							}
						: {}),
					...(nextProviders !== undefined ? { providers: nextProviders } : {}),
					...(nextAssignments !== undefined
						? { assignments: nextAssignments }
						: {}),
					...(nextProduction !== undefined
						? { production: nextProduction }
						: {}),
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
		async readWriterCatalog(): Promise<WriterCatalog> {
			const current = requireConfig(await read())
			return (
				current.production?.writerCatalog ?? { presets: [], defaultId: null }
			)
		},
		updateWriterCatalog(
			change: (catalog: WriterCatalog) => WriterCatalog,
		): Promise<WriterCatalog> {
			return serialize(async () => {
				const current = requireConfig(await readUnlocked())
				const production = current.production ?? defaultProduction
				const writerCatalog = change(
					production.writerCatalog ?? { presets: [], defaultId: null },
				)
				const next = {
					...current,
					production: { ...production, writerCatalog },
				}
				if (!configValidator.check(next))
					throw { code: 'invalid_config', message: '编剧预设无效。' }
				await write(next)
				return writerCatalog
			})
		},
		updateWriter(
			change: (before: WriterSettings) => WriterSettings,
			options?: {
				signal?: AbortSignal
				onCommit?: (before: WriterSettings) => void
			},
		): Promise<WriterSettings> {
			return serialize(async () => {
				const { signal, onCommit } = options ?? {}
				signal?.throwIfAborted()
				const current = requireConfig(await readUnlocked())
				signal?.throwIfAborted()
				const production = current.production ?? defaultProduction
				const writer = change(production.writer)
				const next = { ...current, production: { ...production, writer } }
				if (!configValidator.check(next) || !validWriter(next.production)) {
					throw { code: 'invalid_config', message: '配置更新字段无效' }
				}
				await writeConfigFile(userData, path, next, cipher, {
					signal,
					onCommit: onCommit && (() => onCommit(production.writer)),
				})
				return writer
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
				// Reset is the creator's last recovery operation, so it must run even
				// when the migration IO is broken — but only errors the disk can
				// actually produce may be overridden. Anything else (a bug in the
				// migration code) propagates rather than letting reset overwrite a
				// possibly-healthy config.
				let broken: boolean
				try {
					broken = 'configError' in (await readUnlocked())
				} catch (error) {
					if (!isFsError(error)) throw error
					// A raw IO failure (a crashed migration write, a full disk, a
					// permissions problem) says nothing about the health of the
					// config itself: reset is 'restore defaults' and goes ahead
					// rather than fail the one recovery operation a creator has when
					// migration IO is broken. The file is not a confirmed-broken
					// config either, so it earns no .bak backup.
					console.error(
						'config reset: read failed with an IO error, restoring defaults anyway',
						error,
					)
					broken = false
				}
				if (broken && original !== undefined)
					await backUpBrokenConfig(path, original)
				const config = defaultConfig()
				await write(config)
				return mask(config, secretStorage)
			})
		},
		async resolveTextModel(slot: TextSlot) {
			const config = requireConfig(await read())
			const { slot: resolvedSlot, resolved } = resolveSlotBinding(config, slot)
			const checked = requireVisionForRole(slot, resolvedSlot, resolved)
			usageRoles.set(checked, { role: `chat-${slot}`, slot: resolvedSlot })
			return checked
		},
		async resolveRoleModel(role: ProductionRole) {
			const config = requireConfig(await read())
			const { slot, resolved } = resolveRoleBinding(config, role)
			const checked = requireVisionForRole(role, slot, resolved)
			usageRoles.set(checked, { role, slot })
			return checked
		},
		async resolveWriterDefaults() {
			const { writer } =
				requireConfig(await read()).production ?? defaultProduction
			return writer
		},
		async resolveTextConcurrency(): Promise<number> {
			const { production } = requireConfig(await read())
			return production?.textConcurrency ?? 6
		},
		/**
		 * CFG-1/CFG-2 preflight table over the live config: every production
		 * role, chat connection and the image model resolved through the real
		 * resolution paths, with structured per-role problems. Pure data — the
		 * UI renders the banner/deep links. Throws the same invalid_config
		 * command error as other resolution methods when the file is broken.
		 */
		async preflight(scope?: import('./preflight-compute').PreflightScope) {
			return computePreflight(requireConfig(await read()), scope)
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
					connection: providerImageConnection(config.models.image, hit),
				}
			}
			return {
				kind: 'text' as const,
				vision: Boolean(hit.model.vision),
				connection: providerTextConnection(hit),
			}
		},
		migrateLegacyProviders(): Promise<MaskedConfig> {
			return serialize(async () =>
				migrateLegacyProvidersBody({
					requireConfig,
					readUnlocked,
					write,
					secretStorage,
				}),
			)
		},
	}
}
