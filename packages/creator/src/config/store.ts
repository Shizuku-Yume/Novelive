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
import { isFsError } from '../fs-error'
import { usageRoles } from '../usage/text-slots'
import { type ConfigCipher, isDecryptError } from './cipher'
import { computePreflight } from './preflight-compute'
import { migrateLegacyProviders as migrateLegacyProvidersBody } from './providers'
import {
	defaultConfig,
	defaultProduction,
	findProviderModel,
	imageModel,
	pruneAssignments,
	pruneRoleModels,
	requireVisionForRole,
	resolveRoleBinding,
	textModel,
	validProviders,
	validWriter,
} from './resolve'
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
} from './schema'
import { fileContainsLegacySecrets, mapKeys, migrateKeys } from './secrets'
import {
	mask,
	type SecretStorageState,
	updateModel,
	updateProviders,
} from './views'

const configValidator = compile(privateConfigSchema)
const updateValidator = compile(configUpdateSchema)

/**
 * Strip retired writer-preset sampling keys (`temperature`, `topP`, `maxTokens`)
 * from legacy `config.json` payloads before strict schema validation so existing
 * user configs remain readable across upgrades.
 */
function stripRetiredPresetFields(input: unknown): unknown {
	if (typeof input !== 'object' || input === null || Array.isArray(input))
		return input
	const root = input as {
		production?: { writer?: { presets?: unknown[] } }
	}
	const presets = root.production?.writer?.presets
	if (!Array.isArray(presets)) return input
	let changed = false
	const cleaned = presets.map((entry) => {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
			return entry
		if (
			!('temperature' in entry) &&
			!('topP' in entry) &&
			!('maxTokens' in entry)
		)
			return entry
		changed = true
		const {
			temperature: _temperature,
			topP: _topP,
			maxTokens: _maxTokens,
			...rest
		} = entry as Record<string, unknown>
		return rest
	})
	if (!changed) return input
	return {
		...root,
		production: {
			...root.production,
			writer: {
				...root.production?.writer,
				presets: cleaned,
			},
		},
	}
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
			// A missing file is a fresh install — fall through to the defaults.
			// Every other read failure is a user-visible config problem, not a
			// missing file: the settings page surfaces `unreadable` instead of
			// silently re-entering defaults over a healthy config.
			if (isFsError(error, 'ENOENT')) {
				// IMP-2：首次运行把工程文件夹默认种到 <文档>/Novelive，
				// 与 docs/ux.md 一致；桌面主进程经 NL_DOCUMENTS_DIR 传入，
				// 非桌面宿主（测试、eval）没有该变量就保持空字符串，由
				// 导入向导在界面上指出真正的 blocker。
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
			// Narrowed to the one failure JSON.parse can produce here.
			if (error instanceof SyntaxError) return configError('invalid_json')
			throw error
		}
		const normalized = stripRetiredPresetFields(input)
		if (
			!configValidator.check(normalized) ||
			(normalized.production && !validWriter(normalized.production)) ||
			(normalized.providers && !validProviders(normalized.providers))
		)
			return configError('invalid_fields')
		// Only genuine decrypt failures — a wrong data key, tampered ciphertext,
		// legacy values the retired key cannot open — may become `decrypt_failed`;
		// the cipher stamps them with a domain code so nothing else is swallowed.
		// IO errors in the migration write-back or backup rewrite below must
		// propagate as-is: misreporting a full disk or a permission failure as
		// `decrypt_failed` would tell the creator to re-enter API keys and, worse,
		// let reset() treat the healthy config as broken and overwrite it.
		let migrated: Config
		let decrypted: Config
		try {
			migrated = migrateKeys(normalized, cipher)
			decrypted = mapKeys(migrated, (apiKey) =>
				apiKey ? cipher.open(apiKey) : '',
			)
		} catch (error) {
			if (isDecryptError(error)) return configError('decrypt_failed')
			throw error
		}
		// One-time migration: legacy ciphertext in the config is re-sealed
		// and written back atomically; every backup file is rewritten too
		// (undecryptable legacy secrets redacted — see migrateBackups), so
		// no legacy `v1:` ciphertext survives anywhere in the data directory.
		// A crashed migration is retried on the next read.
		if (migrated !== normalized) await write(decrypted)
		if (migrated !== normalized || (await backupsContainLegacySecrets()))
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
			} catch (error) {
				// Narrowed to the one failure JSON.parse can produce: an
				// unparseable backup is not a valid config object, so it falls
				// through to the neutralization placeholder below.
				if (!(error instanceof SyntaxError)) throw error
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
			const normalizedBackup = stripRetiredPresetFields(backup)
			if (configValidator.check(normalizedBackup)) {
				try {
					// Reuse the config migration: legacy values are opened with the
					// retired key and re-sealed; already-`v2:` values are verified
					// against the current cipher and kept, so a backup written
					// mid-migration (crash window) still migrates instead of being
					// dropped. Legacy ciphertext the retired key cannot open is
					// redacted rather than fatal.
					migrated = `${JSON.stringify(migrateKeys(normalizedBackup, cipher, ''), null, 2)}\n`
				} catch (error) {
					// A `v2:` secret the data key cannot open neutralizes the backup
					// (documented below) — anything unexpected propagates.
					if (!isDecryptError(error)) throw error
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
				const nextProduction =
					production || (providers !== undefined && current.production)
						? {
								roleModels: pruneRoleModels(nextProviders ?? [], {
									...currentProduction.roleModels,
									...production?.roleModels,
								}),
								writer: production?.writer ?? currentProduction.writer,
								textConcurrency:
									production?.textConcurrency ??
									currentProduction.textConcurrency,
							}
						: current.production
				const next: Config = {
					...current,
					...app,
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
				if (broken && original !== undefined) await backUpBrokenConfig(original)
				const config = defaultConfig()
				await write(config)
				return mask(config, secretStorage)
			})
		},
		async resolveTextModel(slot: TextSlot) {
			const config = requireConfig(await read())
			// 连接完整性（缺模型/密钥/地址/上下文）不在解析期抛出：解析可能
			// 早于实际使用，一个从不被调用的角色不该阻塞流程（空卷重新综合
			// 就不构建任何模型）。结构化 invalid_config 在使用点
			// （buildTextModel）抛出，角色身份随连接对象携带（usageRoles）。
			// 解析期仍校验的是识图能力——它是按角色声明的解析约束。
			const resolved = requireVisionForRole(slot, slot, textModel(config, slot))
			// 裸槽解析是聊天管线的连接（chat/project.ts 的 main/fast）与
			// 设置页的连接测试；角色名与预检表的 chat-* 行一致，
			// 错误文案才能指到创作者在预检横幅里看到的同一个名字。
			usageRoles.set(resolved, { role: `chat-${slot}`, slot })
			return resolved
		},
		async resolveRoleModel(role: ProductionRole) {
			const config = requireConfig(await read())
			const { slot, resolved } = resolveRoleBinding(config, role)
			const checked = requireVisionForRole(role, slot, resolved)
			usageRoles.set(checked, { role, slot })
			return checked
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
		/**
		 * CFG-1/CFG-2 preflight table over the live config: every production
		 * role, chat connection and the image model resolved through the real
		 * resolution paths, with structured per-role problems. Pure data — the
		 * UI renders the banner/deep links. Throws the same invalid_config
		 * command error as other resolution methods when the file is broken.
		 */
		async preflight() {
			return computePreflight(requireConfig(await read()))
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
