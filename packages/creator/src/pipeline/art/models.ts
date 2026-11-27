import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { compile, type Schema } from '@earendil-works/pi-schema'
import OpenAI, { toFile } from 'openai'
import type { CommandError } from '../../contract'
import {
	type ImageCapability,
	type ImageConfig,
	imageError,
	imageProvider,
} from '../../models/image'
import { imageDownloadUpstream } from '../../models/image/download'
import {
	buildTextModel,
	createTextStream,
	parseModelJson,
	type TextConnection,
	textResultError,
} from '../../models/text'
import {
	createReplayFetch,
	inheritSpendGuard,
	isCheckpointReply,
	isSpendGuardedFetch,
	legacyImageDownload,
	type ReplayOptions,
} from '../../replay'
import { recordImageUsage } from '../../usage'
import { hasSettledImage, SpendBudgetError } from '../../usage/spend'
import type { Dimensions } from './check'

export type ModelOptions = { signal?: AbortSignal; replay?: ReplayOptions }
type JsonOptions = ModelOptions & {
	maxTokens?: number
	reasoningRetry?: boolean
	onUsableReply?: (save: () => Promise<void>) => void
}

export class ArtResponseFormatError extends Error {
	constructor(
		message: string,
		readonly rejected: unknown,
	) {
		super(message)
	}
}

export class ArtResponseSchemaError extends ArtResponseFormatError {}

export async function artJson<T>(
	connection: TextConnection,
	prompt: string,
	schema: Schema<T>,
	options: JsonOptions,
	images: readonly Buffer[] = [],
	formatRepair: 'once' | 'caller' = 'once',
): Promise<T> {
	const request = (suffix: string) =>
		requestArtJson(connection, prompt + suffix, schema, options, images)
	try {
		return await request('')
	} catch (error) {
		if (formatRepair === 'caller' || !(error instanceof ArtResponseFormatError))
			throw error
		return request(
			`\nThe previous reply was invalid: ${error.message}. Return only corrected JSON matching the requested format.`,
		)
	}
}

function checkedReplay(fetch: typeof globalThis.fetch) {
	let failure: unknown
	return {
		get failure() {
			return failure
		},
		fetch: inheritSpendGuard(fetch, async (input, init) => {
			try {
				return await fetch(input, init)
			} catch (error) {
				if (
					error instanceof SpendBudgetError ||
					(error instanceof Error &&
						error.message.startsWith('Missing strict replay cassette:'))
				)
					failure = error
				throw error
			}
		}),
	}
}

export function imageRenderer(
	config: ImageConfig,
	options: ModelOptions,
	generationReplay = options.replay,
) {
	const generationPositions = new Map<string, number>()
	const downloadPositions = new Map<string, number>()
	return (
		prompt: string,
		refs: readonly Buffer[],
		size: Dimensions,
		transparent: boolean,
		attempt?: {
			job: string
			settingsVersion: string
			ordinal: number
			legacy: boolean
		},
	) =>
		imageRequest(
			config,
			options,
			attempt && generationReplay?.checkpointDirectory
				? {
						...generationReplay,
						checkpointDirectory: join(
							generationReplay.checkpointDirectory,
							'attempts',
							attempt.job,
							attempt.settingsVersion,
							String(attempt.ordinal),
						),
						checkpointFallbackDirectory:
							attempt.ordinal === 0 && attempt.legacy
								? generationReplay.checkpointDirectory
								: undefined,
					}
				: generationReplay,
			generationPositions,
			downloadPositions,
			generationReplay?.checkpointDirectory,
		)(prompt, refs, size, transparent)
}

function imageRequest(
	config: ImageConfig,
	options: ModelOptions,
	generationReplay: ReplayOptions | undefined,
	generationPositions: Map<string, number>,
	downloadPositions: Map<string, number>,
	downloadCheckpointDirectory: string | undefined,
) {
	let saveGeneration: (() => Promise<void>) | undefined
	let saveDownload: (() => Promise<void>) | undefined
	const checkpointDirectory = generationReplay?.checkpointDirectory
	const responseId = checkpointDirectory
		? randomBytes(32).toString('hex')
		: undefined
	let downloadResponseId = responseId
	let legacySource: string | undefined
	const provider = imageProvider(config.baseUrl, config.model)
	const timeout = 90_000
	const upstream = generationReplay?.fetch ?? globalThis.fetch
	const replay = checkedReplay(
		createReplayFetch(
			{
				...generationReplay,
				checkpointResponse: (response) => response.ok,
				checkpointResponseId: responseId,
				onCheckpointHit: (allowance, id, source) => {
					downloadResponseId = id
					if (!id) legacySource = source
					generationReplay?.onCheckpointHit?.(allowance, id, source)
				},
				onCheckpointReply: (save) => {
					saveGeneration = save
				},
				fetch: inheritSpendGuard(upstream, (input, init) => {
					if (!metered) return upstream(input, init)
					const request = new Request(input, init)
					// The timeout must start at dispatch, not when the SDK call
					// begins waiting for budget admission. The SDK-level signal is
					// composed with the client timer (which starts before
					// admission), so the metered request listens only to the
					// caller's own signal and the dispatch-time deadline instead.
					return upstream(
						new Request(request, {
							signal: AbortSignal.any(
								[options.signal, AbortSignal.timeout(timeout)].filter(
									(signal): signal is AbortSignal => signal !== undefined,
								),
							),
						}),
					)
				}),
			},
			generationPositions,
		),
	)
	const metered = isSpendGuardedFetch(replay.fetch)
	const client = new OpenAI({
		baseURL: config.baseUrl,
		apiKey: config.apiKey,
		fetch: Object.assign(replay.fetch, { Response }),
		timeout,
		maxRetries: 2,
	})
	return async (
		prompt: string,
		refs: readonly Buffer[],
		size: Dimensions,
		transparent: boolean,
	): Promise<
		| { bytes: Buffer }
		| { error: CommandError; referenceModerated?: true; doNotRegenerate?: true }
	> => {
		const capability: ImageCapability = refs.length
			? 'edit'
			: transparent
				? 'transparent'
				: 'generate'
		const parameters = {
			model: config.model,
			prompt,
			size: `${size.width}x${size.height}` as const,
		}
		const signal = options.signal
		const output = transparent
			? ({ background: 'transparent', output_format: 'png' } as const)
			: {}
		const seedream = provider !== 'openai'
		const requestOptions = {
			signal,
			...(metered
				? {
						// Metered requests diverge from unmetered ones twice over.
						// The SDK timer starts before budget admission, while the
						// metered network deadline only starts at dispatch (the
						// admission wrapper applies it to the underlying request), so
						// the per-request timeout is the SDK's own ten-minute backstop
						// for the whole operation. And once admitted, every transport
						// failure is a post-dispatch unknown outcome — the provider may
						// still complete and bill the generation, and the unsettled
						// reservation conservatively counts as spent, so an automatic
						// re-dispatch would multiply spend and deadlock the budget.
						// Retry decisions for metered calls belong to the pipeline,
						// which knows the failure type.
						timeout: 600_000,
						maxRetries: 0,
					}
				: {}),
		}
		let generationSucceeded = false
		try {
			signal?.throwIfAborted()
			const generation = seedream
				? client.images.generate(parameters, {
						...requestOptions,
						body: {
							...parameters,
							...output,
							watermark: false,
							response_format: 'b64_json',
							...(refs.length
								? {
										image: refs.map(
											(ref) =>
												`data:image/png;base64,${ref.toString('base64')}`,
										),
									}
								: {}),
						},
					})
				: refs.length
					? client.images.edit(
							{
								...parameters,
								...output,
								n: 1,
								quality: config.quality,
								image: await Promise.all(
									refs.map((ref, index) =>
										toFile(ref, `ref-${index + 1}.png`, { type: 'image/png' }),
									),
								),
							},
							requestOptions,
						)
					: client.images.generate(
							{ ...parameters, ...output, n: 1, quality: config.quality },
							requestOptions,
						)
			const raw = await generation.asResponse()
			generationSucceeded = raw.ok
			const replayed = isCheckpointReply(raw)
			const response = await generation
			if (!replayed)
				recordImageUsage(
					config.model,
					response.data?.filter((image) => image.b64_json || image.url)
						.length ?? 0,
				)
			const image = response.data?.[0] as
				| {
						b64_json?: string
						url?: string
						error?: { code: string; message: string }
				  }
				| undefined
			if (seedream && image?.error && !image.b64_json && !image.url) {
				generationSucceeded = false
				throw new OpenAI.APIError(
					400,
					image.error,
					image.error.message,
					new Headers(),
				)
			}
			if (image?.b64_json) {
				await saveGeneration?.()
				return { bytes: Buffer.from(image.b64_json, 'base64') }
			}
			if (image?.url) {
				const url = new URL(image.url)
				if (legacySource) {
					const bytes = await legacyImageDownload(legacySource, url)
					signal?.throwIfAborted()
					if (bytes) return { bytes }
				}
				if (replayed && url.origin === 'https://relay.invalid') {
					const relay = new URL(config.baseUrl)
					url.protocol = relay.protocol
					url.host = relay.host
				}
				const settled = hasSettledImage(raw)
				if (settled) await saveGeneration?.()
				const download = createReplayFetch(
					{
						...generationReplay,
						checkpointFallbackDirectory: undefined,
						checkpointDirectory:
							downloadCheckpointDirectory && downloadResponseId
								? join(
										downloadCheckpointDirectory,
										'downloads',
										downloadResponseId,
									)
								: undefined,
						checkpointResponse: (response) => response.ok,
						onCheckpointReply: (save) => {
							saveDownload = save
						},
						fetch: imageDownloadUpstream(
							config.baseUrl,
							generationReplay?.fetch,
						),
						spend: undefined,
					},
					downloadPositions,
				)
				const deadline = AbortSignal.timeout(90_000)
				const downloadSignal = signal
					? AbortSignal.any([signal, deadline])
					: deadline
				// Downloads retry by error category regardless of spend metering:
				// connection failures, timeouts, 429 and 5xx are transient; other
				// statuses are definitive.
				for (let attempt = 0; attempt < 3; attempt++) {
					try {
						const response = await download(url, {
							signal: downloadSignal,
						})
						if (response.ok) {
							const bytes = Buffer.from(await response.arrayBuffer())
							if (bytes.length) {
								await saveDownload?.()
								if (!settled) await saveGeneration?.()
							}
							return { bytes }
						}
						await response.body?.cancel()
						if (response.status < 500 && response.status !== 429) break
					} catch (error) {
						downloadSignal.throwIfAborted()
						if (attempt === 2) throw error
					}
				}
				throw new OpenAI.APIConnectionError({
					message: 'Image download failed',
				})
			}
			throw new Error('Empty image response')
		} catch (error) {
			if (replay.failure) throw replay.failure
			if (
				error instanceof Error &&
				error.message.startsWith('Missing strict replay cassette:')
			)
				throw error
			const failure = imageError(error, capability, signal)
			const status = error instanceof OpenAI.APIError ? error.status : undefined
			const doNotRegenerate =
				metered &&
				(generationSucceeded ||
					error instanceof OpenAI.APIConnectionError ||
					status === 408 ||
					status === 409 ||
					(status ?? 0) >= 500)
			const referenceModerated =
				failure.code === 'moderation' &&
				error instanceof OpenAI.APIError &&
				/^InputImage(?:SensitiveContentDetected|RiskDetection)(?:\.|$)/i.test(
					error.code ?? '',
				)
			return {
				error: failure,
				...(doNotRegenerate && { doNotRegenerate: true }),
				...(referenceModerated && { referenceModerated: true }),
			}
		}
	}
}

async function requestArtJson<T>(
	connection: TextConnection,
	prompt: string,
	schema: Schema<T>,
	options: JsonOptions,
	images: readonly Buffer[],
): Promise<T> {
	const model = buildTextModel(connection, images.length > 0)
	let saveReply: (() => Promise<void>) | undefined
	const request = (attempt: number) =>
		checkedReplay(
			createReplayFetch({
				...options.replay,
				...(attempt > 0 &&
					options.replay?.checkpointDirectory && {
						checkpointDirectory: join(
							options.replay.checkpointDirectory,
							`reasoning-retry-${attempt}`,
						),
						checkpointFallbackDirectory: options.replay.checkpointDirectory,
						checkpointFallbackClaim: undefined,
					}),
				onCheckpointReply: (save) => {
					saveReply = save
				},
			}),
		)
	const initialReplay = request(0)
	let replay = initialReplay
	const content = [
		{ type: 'text' as const, text: prompt },
		...images.map((png) => ({
			type: 'image' as const,
			mimeType: 'image/png',
			data: png.toString('base64'),
		})),
	]
	const response = await createTextStream({
		fetch: inheritSpendGuard(replay.fetch, (input, init) =>
			replay.fetch(input, init),
		),
		// Reply-checkpoint callers opt into transparent resends of usage-free
		// successes: the spend ledger cannot settle them, so they are re-sent
		// inside the stream instead of consumed. Without checkpoint machinery
		// the reply is delivered and output validation decides.
		...(options.replay?.checkpointDirectory && { resendUnsettled: true }),
		...(options.reasoningRetry && {
			async onReasoningRetry() {
				await saveReply?.()
				saveReply = undefined
				replay = request(1)
			},
		}),
	})(
		model,
		normalizeContext({
			messages: [{ role: 'user', content, timestamp: 0 }],
		}),
		{
			apiKey: connection.apiKey,
			signal: options.signal,
			// A reasoning-only reply is resent once at up to twice the initial
			// cap (createTextStream). `outputLimit` is the ceiling for that raise:
			// the operator's configured `maxOutputTokens` when set, uncapped when
			// unset (the derived model ceiling is a default, not operator intent).
			// The initial cap reserves exactly one doubling of headroom below the
			// ceiling unless the caller pins `maxTokens` explicitly — without
			// that headroom the first reasoning-only answer would end the step in
			// reasoning_limit with no room for the transparent retry, and a cap
			// already at the ceiling fails instead of multiplying spend past the
			// configured bound.
			...(options.reasoningRetry
				? {
						maxTokens:
							options.maxTokens !== undefined
								? Math.min(
										options.maxTokens,
										connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
									)
								: Math.max(
										1,
										Math.floor(
											Math.min(
												model.maxTokens,
												connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
											) / 2,
										),
									),
						outputLimit: connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
					}
				: options.maxTokens === undefined
					? {}
					: {
							maxTokens: Math.min(
								options.maxTokens,
								connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
							),
							outputLimit:
								connection.maxOutputTokens ?? Number.MAX_SAFE_INTEGER,
						}),
		},
	).result()
	options.signal?.throwIfAborted()
	if (replay.failure) throw replay.failure
	if (response.stopReason !== 'stop') {
		const error = textResultError(
			response,
			`Art model stopped: ${response.stopReason}`,
		)
		if (
			options.reasoningRetry &&
			error.code === 'reasoning_limit' &&
			replay === initialReplay
		)
			await saveReply?.()
		throw error
	}
	const text = response.content
		.flatMap((part) => (part.type === 'text' ? [part.text] : []))
		.join('')
	if (text.trim() && saveReply) {
		if (options.onUsableReply) options.onUsableReply(saveReply)
		else await saveReply()
	}
	let value: unknown
	try {
		value = parseModelJson(text)
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		throw new ArtResponseFormatError(
			'Art model returned invalid JSON',
			undefined,
		)
	}
	const validated = compile(schema).validate(value)
	if (!validated.ok)
		throw new ArtResponseSchemaError(JSON.stringify(validated.errors), value)
	return validated.value
}
