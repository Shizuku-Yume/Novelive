import type { Api, Context, ImageContent, Model } from '@earendil-works/pi-ai'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import type {
	CapabilityCheck,
	ModelCapability,
	TextCapabilities,
} from '../../agent/policy.js'
import { TextModelError, textResultError } from './errors.js'
import {
	buildTextModel,
	type TextConnection,
	textConnectionImage,
} from './model.js'
import {
	createTextStream,
	type StreamPolicy,
	type TextStreamOptions,
} from './stream.js'

function forcedProbeToolChoice(api: Api, name: string): unknown {
	switch (api) {
		case 'anthropic-messages':
			return { type: 'tool', name }
		case 'openai-completions':
			return { type: 'function', function: { name } }
		case 'openai-responses':
			return { type: 'function', name }
		case 'google-generative-ai':
			return { mode: 'ANY', allowedFunctionNames: [name] }
		default:
			return undefined
	}
}

async function probeForcedToolAndSchema(
	config: TextConnection,
	model: Model<Api>,
	options: StreamPolicy & { signal?: AbortSignal },
): Promise<{ forcedTool: CapabilityCheck; strictSchema: CapabilityCheck }> {
	const toolName = 'probe_ok'
	const probeTool = {
		name: toolName,
		description: 'Confirm connectivity and structured tool invocation.',
		parameters: {
			type: 'object',
			properties: {
				ok: { type: 'boolean' },
			},
			required: ['ok'],
			additionalProperties: false,
		},
	}
	try {
		const stream = createTextStream({
			...options,
			retryOwner: 'none',
			turnRetries: 0,
		})(
			model,
			normalizeContext({
				messages: [
					{
						role: 'user',
						content: `Call the ${toolName} tool with {"ok": true}.`,
						timestamp: Date.now(),
					},
				],
				tools: [probeTool as unknown as NonNullable<Context['tools']>[number]],
			}),
			{
				apiKey: config.apiKey,
				signal: options.signal,
				maxTokens: 64,
				cacheRetention: 'none',
				toolChoice: forcedProbeToolChoice(model.api, toolName),
			} as TextStreamOptions,
		)
		const result = await stream.result()
		if (result.stopReason === 'error' || result.stopReason === 'aborted') {
			const detail =
				result.errorMessage ?? `Probe stopped with ${result.stopReason}`
			return {
				forcedTool: { supported: false, detail },
				strictSchema: { supported: false, detail },
			}
		}
		const call = result.content.find(
			(block): block is Extract<typeof block, { type: 'toolCall' }> =>
				block.type === 'toolCall' && block.name === toolName,
		)
		if (!call) {
			return {
				forcedTool: {
					supported: false,
					detail: 'Model did not invoke the forced tool',
				},
				strictSchema: {
					supported: false,
					detail: 'No tool call returned for schema validation',
				},
			}
		}
		const args = call.arguments
		const validSchema =
			typeof args === 'object' &&
			args !== null &&
			!Array.isArray(args) &&
			typeof (args as Record<string, unknown>).ok === 'boolean' &&
			Object.keys(args).every((key) => key === 'ok')
		return {
			forcedTool: { supported: true },
			strictSchema: validSchema
				? { supported: true }
				: {
						supported: false,
						detail: 'Tool arguments did not satisfy strict schema',
					},
		}
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error)
		return {
			forcedTool: { supported: false, detail },
			strictSchema: { supported: false, detail },
		}
	}
}

async function probeCancellation(
	config: TextConnection,
	model: Model<Api>,
	options: StreamPolicy,
): Promise<CapabilityCheck> {
	const controller = new AbortController()
	controller.abort(new Error('capability cancel probe'))
	try {
		const stream = createTextStream({
			...options,
			retryOwner: 'none',
			turnRetries: 0,
		})(
			model,
			normalizeContext({
				messages: [
					{
						role: 'user',
						content: 'Reply with OK.',
						timestamp: Date.now(),
					},
				],
			}),
			{
				apiKey: config.apiKey,
				signal: controller.signal,
				maxTokens: 16,
				cacheRetention: 'none',
			},
		)
		const result = await stream.result()
		return result.stopReason === 'aborted'
			? { supported: true }
			: {
					supported: false,
					detail: `Expected aborted stopReason, received ${result.stopReason}`,
				}
	} catch (error) {
		if (error instanceof TextModelError && error.code === 'cancelled') {
			return { supported: true }
		}
		return {
			supported: false,
			detail: error instanceof Error ? error.message : String(error),
		}
	}
}

export async function probeTextCapabilities(
	config: TextConnection,
	options: StreamPolicy & {
		signal?: AbortSignal
		capabilities?: readonly ModelCapability[]
		image?: ImageContent
	} = {},
): Promise<Partial<TextCapabilities>> {
	const requested = new Set<ModelCapability>(
		options.capabilities ?? [
			'forced_tool',
			'strict_schema',
			'cancel',
			...(options.image || config.vision ? (['vision'] as const) : []),
		],
	)
	const model = buildTextModel(config)
	const results: Partial<TextCapabilities> = {}
	if (requested.has('forced_tool') || requested.has('strict_schema')) {
		const probed = await probeForcedToolAndSchema(config, model, options)
		if (requested.has('forced_tool')) results.forced_tool = probed.forcedTool
		if (requested.has('strict_schema'))
			results.strict_schema = probed.strictSchema
	}
	if (requested.has('vision')) {
		const probeImage = options.image ?? textConnectionImage
		try {
			await testTextConnection(
				{ ...config, vision: true },
				{ ...options, image: probeImage, probeCapabilities: false },
			)
			results.vision = { supported: true }
		} catch (error) {
			results.vision = {
				supported: false,
				detail: error instanceof Error ? error.message : String(error),
			}
		}
	}
	if (requested.has('cancel')) {
		results.cancel = await probeCancellation(config, model, options)
	}
	return results
}

export async function testTextConnection(
	config: TextConnection,
	options: StreamPolicy & {
		signal?: AbortSignal
		image?: ImageContent
		probeCapabilities?: boolean | readonly ModelCapability[]
	} = {},
) {
	const model = buildTextModel(config)
	const stream = createTextStream(options)(
		model,
		normalizeContext({
			messages: [
				{
					role: 'user',
					content: [
						{
							type: 'text',
							text: options.image
								? 'Briefly describe the attached image in one short sentence.'
								: 'Reply with just OK.',
						},
						...(options.image ? [options.image] : []),
					],
					timestamp: Date.now(),
				},
			],
		}),
		{
			apiKey: config.apiKey,
			signal: options.signal,
			maxTokens: 32,
			// A 32-token connectivity probe has no reusable prefix, so caching
			// would only write noise into the provider's cache.
			cacheRetention: 'none',
		},
	)
	const result = await stream.result()
	if (result.stopReason === 'error' || result.stopReason === 'aborted') {
		throw textResultError(result, 'Model connection test failed')
	}
	if (!options.probeCapabilities) {
		return { usage: result.usage }
	}
	const requested: readonly ModelCapability[] =
		Array.isArray(options.probeCapabilities) &&
		options.probeCapabilities.length > 0
			? options.probeCapabilities
			: [
					'forced_tool',
					'strict_schema',
					'cancel',
					...(options.image ? (['vision'] as const) : []),
				]
	const capabilities = await probeTextCapabilities(config, {
		...options,
		capabilities: requested.filter(
			(cap) => !(cap === 'vision' && options.image !== undefined),
		),
	})
	if (requested.includes('vision') && options.image !== undefined) {
		capabilities.vision = { supported: true }
	}
	return { usage: result.usage, capabilities }
}
