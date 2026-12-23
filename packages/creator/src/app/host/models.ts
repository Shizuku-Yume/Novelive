import type { ConfigStore } from '../../config'
import type { CommandOutput } from '../../contract'
import { thinkingLevels } from '../../contract/settings'
import { catalogModel, supportedLevels } from '../../infra/config'
import { extractOpenRouterCapabilities } from '../../models'
import { createReplayFetch, type ReplayOptions } from '../../replay'
import type {
	CapabilityHandlerModule,
	CommandRegistryLike,
	HostHandlerContext,
} from './types'

/**
 * Model probing and listing commands of the creator host runtime: provider
 * model discovery, catalog enrichment, and connection tests.
 */
export function registerModelCommands(
	registry: CommandRegistryLike,
	deps: {
		config: ConfigStore
		cacheDir: string
		strictReplayOptions(): ReplayOptions | undefined
	},
) {
	const { config, cacheDir, strictReplayOptions } = deps
	registry.register('config.revealProviderKey', async ({ providerId }) => ({
		apiKey: (await config.resolveProvider(providerId)).apiKey,
	}))
	registry.register('model.suggestCatalogCapabilities', async (model) => {
		const entry = catalogModel(model)
		const defaults = supportedLevels(entry, model.format)
		return {
			contextWindow: entry?.contextWindow ?? null,
			vision: entry?.input.includes('image') ? (true as const) : null,
			available: entry
				? defaults
				: supportedLevels(undefined, model.format, [...thinkingLevels]),
			defaults,
			canDisable: entry?.thinkingLevelMap?.off !== null,
		}
	})
	registry.register(
		'model.fetchProviderModels',
		async ({ providerId }, signal) => {
			const provider = await config.resolveProvider(providerId)
			const base = provider.baseUrl.trim().replace(/\/+$/, '')
			if (!base) {
				throw { code: 'invalid_config', message: '请先填写接口地址。' }
			}
			const isAnthropic = provider.format === 'anthropic-messages'
			const versioned = /\/v\d+\w*$/.test(base)
			// 少写 /v1 很常见：照填写的地址要不到列表，就在后面补上再试。
			const bases = isAnthropic
				? [versioned ? base : `${base}/v1`]
				: versioned
					? [base]
					: [base, `${base}/v1`]
			const headers: Record<string, string> = { Accept: 'application/json' }
			if (provider.apiKey) {
				if (isAnthropic) {
					headers['x-api-key'] = provider.apiKey
					headers['anthropic-version'] = '2023-06-01'
				} else {
					headers.Authorization = `Bearer ${provider.apiKey}`
				}
			}
			let payload: unknown
			let found: string | undefined
			for (const candidate of bases) {
				let response: Response
				try {
					response = await fetch(`${candidate}/models`, { headers, signal })
				} catch (error) {
					if (signal.aborted) throw { code: 'cancelled', message: '已取消。' }
					throw {
						code: 'network',
						message:
							error instanceof Error ? error.message : '无法连接到供应商接口',
					}
				}
				if (response.status === 401 || response.status === 403) {
					throw { code: 'auth', message: `HTTP ${response.status}` }
				}
				if (response.status === 404 || response.status === 405) continue
				if (!response.ok) {
					throw { code: 'network', message: `HTTP ${response.status}` }
				}
				try {
					payload = await response.json()
				} catch (error) {
					if (signal.aborted) throw { code: 'cancelled', message: '已取消。' }
					// 网关首页会对任何路径都回一张网页。
					if (error instanceof SyntaxError) continue
					throw error
				}
				found = candidate
				break
			}
			if (!found)
				throw {
					code: 'model_list_missing',
					message: `${bases.join('、')} 没有返回模型列表`,
				}
			const rawList = Array.isArray(payload)
				? payload
				: payload &&
						typeof payload === 'object' &&
						'data' in payload &&
						Array.isArray((payload as { data: unknown }).data)
					? (payload as { data: unknown[] }).data
					: []
			const seen = new Set<string>()
			const models: CommandOutput<'model.fetchProviderModels'>['models'] = []
			for (const item of rawList) {
				if (!item || typeof item !== 'object' || !('id' in item)) continue
				const id = typeof item.id === 'string' ? item.id.trim() : ''
				if (!id || seen.has(id)) continue
				seen.add(id)
				const display =
					'display_name' in item && typeof item.display_name === 'string'
						? item.display_name.trim()
						: ''
				const { matchedId: _, ...capabilities } = extractOpenRouterCapabilities(
					{ ...item, id },
				)
				models.push({
					id,
					...(display && display !== id ? { label: display } : {}),
					...capabilities,
				})
			}
			models.sort((a, b) => a.id.localeCompare(b.id))
			return {
				models,
				...(found !== base && !isAnthropic ? { baseUrl: found } : {}),
			}
		},
	)
	registry.register(
		'model.enrichModels',
		async ({ providerId, models }, signal) => {
			const { enrichModels } = await import('../../models')
			const provider = await config.resolveProvider(providerId)
			return enrichModels(models, {
				providerBaseUrl: provider.baseUrl,
				format: provider.format,
				compat: provider.compat,
				signal,
			})
		},
	)
	registry.register(
		'model.testText',
		async (
			{ slot, providerId, modelId, vision, probeCapabilities, thinkingLevel },
			signal,
		) => {
			const { testTextConnection, textConnectionImage, TextModelError } =
				await import('../../models')
			const resolved =
				providerId && modelId
					? await config.resolveProviderModel(providerId, modelId)
					: undefined
			if (resolved && resolved.kind !== 'text') {
				throw { code: 'invalid_config', message: '所选模型不是文本模型' }
			}
			const targetSlot = slot ?? 'fast'
			const model = resolved
				? resolved.connection
				: await config.resolveTextModel(targetSlot)
			if (thinkingLevel !== undefined) model.thinkingLevel = thinkingLevel
			const testVision = resolved
				? (vision ?? resolved.vision)
				: (vision ?? targetSlot === 'visual')
			const replay = strictReplayOptions()
			try {
				const result = await testTextConnection(
					testVision ? { ...model, vision: true } : model,
					{
						signal,
						image: testVision ? textConnectionImage : undefined,
						probeCapabilities,
						fetch: createReplayFetch(replay),
					},
				)
				return {
					ok: true,
					...('capabilities' in result && result.capabilities
						? { capabilities: result.capabilities }
						: {}),
				} as const
			} catch (error) {
				if (error instanceof TextModelError)
					throw { code: error.code, message: error.message }
				throw error
			}
		},
	)
	registry.register('model.testImage', async (payload, signal) => {
		const { testImage } = await import('../../models')
		const resolved =
			payload.providerId && payload.modelId
				? await config.resolveProviderModel(payload.providerId, payload.modelId)
				: undefined
		if (resolved && resolved.kind !== 'image') {
			throw { code: 'invalid_config', message: '所选模型不是图片模型' }
		}
		const model = resolved
			? resolved.connection
			: await config.resolveImageModel()
		return testImage(model, {
			cacheDir,
			signal,
			replay: strictReplayOptions(),
		})
	})
}

export const modelsHostModule: CapabilityHandlerModule<HostHandlerContext> = {
	capability: 'models',
	register(registry, ctx) {
		registerModelCommands(registry, {
			config: ctx.config,
			cacheDir: ctx.cacheDir,
			strictReplayOptions: () => ctx.strictReplayOptions(),
		})
	},
}
