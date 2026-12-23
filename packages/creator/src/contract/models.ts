import {
	arr,
	bool,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	str,
	union,
} from '@earendil-works/pi-schema'
import { preflightResultSchema } from './config-preflight'
import {
	configErrorSchema,
	configUpdateSchema,
	maskedConfigSchema,
	textCatalogSchema,
} from './config-schema'
import { thinkingLevelSchema, thinkingLevelsSchema } from './settings'
import { commandErrorSchema } from './transport'

// 模型与配置分片：config.*、model.*、debug.* 命令。
const empty = obj({})
const capabilities = {
	contextWindow: opt(int({ minimum: 4096 })),
	maxOutputTokens: opt(int({ minimum: 1 })),
	thinkingLevels: opt(thinkingLevelsSchema),
	vision: opt(bool()),
}
const imageCapability = union([
	obj({ ok: lit(true), path: str(), thumbnail: str() }),
	obj({ ok: lit(false), error: commandErrorSchema }),
])

export const configModelCommands = {
	'config.get': {
		input: empty,
		output: union([maskedConfigSchema, configErrorSchema]),
	},
	'config.update': { input: configUpdateSchema, output: maskedConfigSchema },
	'config.reset': { input: empty, output: maskedConfigSchema },
	'config.migrateLegacyProviders': { input: empty, output: maskedConfigSchema },
	'config.preflight': {
		input: obj({
			workId: opt(str({ minLength: 1 })),
			planRevision: opt(str({ minLength: 1 })),
			chapterId: opt(str({ minLength: 1 })),
		}),
		output: preflightResultSchema,
	},
	'config.revealProviderKey': {
		input: obj({ providerId: str({ minLength: 1 }) }),
		output: obj({ apiKey: str() }),
	},
	'model.suggestCatalogCapabilities': {
		input: textCatalogSchema,
		output: obj({
			contextWindow: nullable(int({ minimum: 4096 })),
			vision: nullable(lit(true)),
			available: thinkingLevelsSchema,
			defaults: thinkingLevelsSchema,
			canDisable: bool(),
		}),
	},
	'model.fetchProviderModels': {
		input: obj({ providerId: str({ minLength: 1 }) }),
		output: obj({
			models: arr(obj({ id: str(), label: opt(str()), ...capabilities })),
			// 地址少写了 /v1 时，真正能用的那个地址。
			baseUrl: opt(str()),
		}),
	},
	'model.enrichModels': {
		input: obj({
			providerId: str({ minLength: 1 }),
			models: arr(
				obj({ id: str({ minLength: 1 }), name: str({ minLength: 1 }) }),
			),
		}),
		output: obj({
			results: arr(
				obj({
					id: str(),
					matched: bool(),
					matchedId: opt(str()),
					sources: opt(arr(oneOf(['models.dev', 'openrouter', 'builtin']))),
					...capabilities,
				}),
			),
			failedSources: opt(
				arr(
					obj({
						source: oneOf(['models.dev', 'openrouter']),
						message: str(),
					}),
				),
			),
		}),
	},
	'model.testText': {
		input: obj({
			slot: opt(oneOf(['fast', 'main', 'writing', 'visual'])),
			providerId: opt(str({ minLength: 1 })),
			modelId: opt(str({ minLength: 1 })),
			vision: opt(bool()),
			thinkingLevel: opt(thinkingLevelSchema),
			probeCapabilities: opt(bool()),
		}),
		output: obj({
			ok: lit(true),
			capabilities: opt(
				obj({
					forced_tool: opt(obj({ supported: bool(), detail: opt(str()) })),
					strict_schema: opt(obj({ supported: bool(), detail: opt(str()) })),
					vision: opt(obj({ supported: bool(), detail: opt(str()) })),
					cancel: opt(obj({ supported: bool(), detail: opt(str()) })),
				}),
			),
		}),
	},
	'model.testImage': {
		input: obj({
			providerId: opt(str({ minLength: 1 })),
			modelId: opt(str({ minLength: 1 })),
		}),
		output: obj({
			generate: imageCapability,
			transparent: imageCapability,
			edit: imageCapability,
		}),
	},
	'debug.sqliteSmoke': {
		input: empty,
		output: obj({ ok: bool(), journalMode: lit('wal'), value: int() }),
	},
	'debug.sharpSmoke': { input: empty, output: obj({ ok: bool() }) },
}
