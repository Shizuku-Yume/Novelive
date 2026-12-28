import sharp from 'sharp'
import { reserveTokenFields } from './reservation'

export type SpendGuard = (
	request: Request,
	send: (
		request: Request,
		quote: Awaited<ReturnType<typeof quoteSpend>>,
	) => Promise<Response>,
) => Promise<Response>

export class SpendBudgetError extends Error {
	readonly code = 'invalid_config'

	constructor(detail: string) {
		super(`已停止模型请求：${detail}`)
	}
}

/**
 * Explicit per-model billing declarations. Every accounting parameter that
 * depends on which model serves a request comes from this caller-supplied
 * declaration — never from matching the model id string in this module
 * (spec §2). Keys are exact model ids the caller knows it will use; a
 * model without an entry is billed by the generic rules below.
 */
export type SpendModelBilling = {
	/**
	 * Reservation factor applied to the requested output tokens (default
	 * 1). Models whose reported usage routinely overshoots the request —
	 * agents that keep generating past `max_tokens` — need a factor large
	 * enough that admissions conservatively cover the overshoot.
	 */
	outputOvershootFactor?: number
	/**
	 * Images reserved per requested generation count `n` (default 1).
	 * Image models that return several output candidates per requested
	 * image declare the multiplier here.
	 */
	imageOutputsPerRequest?: number
	/**
	 * Minimum tokens reserved per requested generation count `n` (default
	 * 0). Image models with a flat per-request minimum bill declare it
	 * here; the reservation is the larger of this floor and the per-image
	 * reservation.
	 */
	imageMinTokensPerRequest?: number
	/**
	 * Flat tokens billed per image input part. When undeclared, image
	 * inputs are billed by the size-based computation of the endpoint's
	 * wire format (tile-based for OpenAI-style endpoints, area-based for
	 * Anthropic-style endpoints).
	 */
	visionTokensPerImage?: number
}

/**
 * The billing inputs of a quote: how much a request reserves before
 * dispatch. `RunBudget` carries the same fields, so a budget can be
 * passed wherever quote options are accepted.
 */
export type SpendQuoteOptions = {
	/** Tokens reserved per image (default 7000). */
	imageTokenReserve?: number
	/** Per-model billing declarations; see `SpendModelBilling`. */
	modelBilling?: Readonly<Record<string, SpendModelBilling>>
}

/**
 * Explicit per-run spending limits. Production runs without a budget
 * (`undefined`); evaluation harnesses and tests pass one explicitly.
 * Nothing in this module reads environment variables: the budget is the
 * single source of truth.
 */
export type RunBudget = SpendQuoteOptions & {
	/** Hard cap on total tokens (input + output, cache traffic included). */
	tokens: number
	/** Hard cap on generated/edited images. */
	images: number
	/**
	 * Soft-stop fraction of `tokens` (default 0.8). Once settled plus
	 * reserved usage crosses `tokens * softFraction`, no new request is
	 * admitted; in-flight requests still settle.
	 */
	softFraction?: number
	/**
	 * Run identifier scoping the reservation ledger. Reservations made
	 * under the same run id are counted together.
	 */
	runId?: string
	/**
	 * Usage CSV path of the recording harness, if any. When unset (or the
	 * file contains no billable rows), reservations recorded without a run
	 * id are conservatively charged to the first run that sees them.
	 */
	usageCsv?: string
	/**
	 * Harness stop switch: when it returns true, new requests are refused
	 * with `SpendBudgetError` while in-flight settlement continues.
	 */
	stopped?: () => boolean
}

export const valid = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function cap(value: number, name: string) {
	if (!valid(value))
		throw new SpendBudgetError(`请设置有效的 ${name}（非负整数）`)
	return value
}

export function object(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
}

function billingFor(
	model: unknown,
	options: SpendQuoteOptions | undefined,
): SpendModelBilling {
	if (typeof model !== 'string') return {}
	const billing = options?.modelBilling?.[model]
	if (!billing) return {}
	const fields: Record<keyof SpendModelBilling, number> = {
		outputOvershootFactor: 1,
		imageOutputsPerRequest: 1,
		imageMinTokensPerRequest: 0,
		visionTokensPerImage: 1,
	}
	for (const [field, value] of Object.entries(billing)) {
		if (!Object.hasOwn(fields, field))
			throw new SpendBudgetError(`未知的 modelBilling 字段 ${field}`)
		const minimum = fields[field as keyof SpendModelBilling]
		if (!valid(value) || value < minimum)
			throw new SpendBudgetError(
				`请将 modelBilling.${field} 设置为不小于 ${minimum} 的整数`,
			)
	}
	return billing
}

function outputFactor(model: unknown, options?: SpendQuoteOptions) {
	return billingFor(model, options).outputOvershootFactor ?? 1
}

export function softTokenLimit(tokenCap: number, fraction = 0.8) {
	if (!(fraction > 0) || fraction > 1)
		throw new SpendBudgetError(
			'请将 softFraction 设置为大于 0 且不超过 1 的小数',
		)
	// Ceiling division avoids binary floating point so that fractions like
	// 0.8 reserve exactly 80% of the cap.
	const scale = 1_000_000n
	const numerator = BigInt(Math.round(fraction * Number(scale)))
	return Number((BigInt(tokenCap) * numerator + scale - 1n) / scale)
}

export function totalUsage(value: unknown) {
	const usage = object(value)
	const input = usage.prompt_tokens ?? usage.input_tokens
	const output = usage.completion_tokens ?? usage.output_tokens
	// Anthropic reports cache traffic outside input_tokens. OpenAI's nested
	// token details, by contrast, are already included in the input count.
	const read = usage.cache_read_input_tokens ?? 0
	const written = usage.cache_creation_input_tokens ?? 0
	const total =
		usage.total_tokens ??
		(valid(input) && valid(output) && valid(read) && valid(written)
			? input + read + written + output
			: undefined)
	return valid(total) && total > 0 ? total : undefined
}

function requestedOutputTokens(
	request: Request,
	body: Record<string, unknown>,
) {
	return new URL(request.url).pathname.replace(/\/$/, '').endsWith('/responses')
		? body.max_output_tokens
		: (body.max_completion_tokens ?? body.max_tokens)
}

function imagePartData(part: Record<string, unknown>): string | undefined {
	if (part.type === 'image_url' || part.type === 'input_image') {
		const url =
			typeof part.image_url === 'string'
				? part.image_url
				: object(part.image_url).url
		const prefix =
			typeof url === 'string' && /^data:image\/[\w.+-]+;base64,/i.exec(url)
		if (typeof url !== 'string' || !prefix) throw new Error()
		return url.slice(prefix[0].length)
	}
	if (part.type === 'image') {
		const source = object(part.source)
		if (
			source.type !== 'base64' ||
			typeof source.media_type !== 'string' ||
			!source.media_type.startsWith('image/') ||
			typeof source.data !== 'string'
		)
			throw new Error()
		return source.data
	}
}

type VisionApi = 'anthropic' | 'openai'

// Documented per-provider image input cost for the size-based wire formats:
// - OpenAI: fit 2048x2048, shortest side ≤768, then 85 + 170 per 512px tile
//   (platform.openai.com/docs/guides/images-vision#calculating-costs).
// - Anthropic: long edge ≤1568, then width*height/750
//   (docs.anthropic.com/en/docs/build-with-claude/vision#evaluate-image-size).
// Providers that bill a flat per-image rate instead (for example 1120
// tokens per image at the default media resolution) declare it explicitly
// through `SpendModelBilling.visionTokensPerImage`.
async function reserveImage(data: string, api: VisionApi, flat?: number) {
	const { format, width, height, pages } = await sharp(
		Buffer.from(data, 'base64'),
	).metadata()
	if (
		!width ||
		!height ||
		!['png', 'jpeg', 'webp', 'gif'].includes(format ?? '') ||
		(pages ?? 1) !== 1
	)
		throw new Error()
	if (flat !== undefined) return flat
	if (api === 'anthropic') {
		const scale = Math.min(1, 1568 / Math.max(width, height))
		return Math.ceil((width * scale * height * scale) / 750)
	}
	const fit = Math.min(1, 2048 / Math.max(width, height))
	const short = Math.min(1, 768 / (Math.min(width, height) * fit))
	const tiles = (edge: number) => Math.ceil((edge * fit * short) / 512)
	return 85 + 170 * tiles(width) * tiles(height)
}

export async function quoteSpend(
	request: Request,
	options?: SpendQuoteOptions,
) {
	const path = new URL(request.url).pathname.replace(/\/$/, '')
	try {
		if (request.method !== 'POST') throw new Error()
		if (/\/images\/(?:generations|edits)$/.test(path)) {
			const multipart = request.headers
				.get('content-type')
				?.startsWith('multipart/')
			const form = multipart ? await request.clone().formData() : undefined
			const body = form ? undefined : object(await request.clone().json())
			const n = (form ? form.get('n') : body?.n) ?? 1
			const model = form ? form.get('model') : body?.model
			const count = typeof n === 'string' && /^\d+$/.test(n) ? Number(n) : n
			if (!valid(count) || count < 1) throw new Error()
			const perImage = cap(
				options?.imageTokenReserve ?? 7000,
				'imageTokenReserve',
			)
			const billing = billingFor(model, options)
			const perRequest = billing.imageOutputsPerRequest ?? 1
			const images = count * perRequest
			const floor = count * (billing.imageMinTokensPerRequest ?? 0)
			const tokens = Math.max(images * perImage, floor)
			if (!perImage || !valid(tokens) || !valid(images)) throw new Error()
			return { tokens, images }
		}
		const responses = path.endsWith('/responses')
		if (!responses && !/\/(?:chat\/completions|messages)$/.test(path))
			throw new Error()
		const body = object(await request.clone().json())
		const output = requestedOutputTokens(request, body)
		const inputKey = responses ? 'input' : 'messages'
		const input = body[inputKey]
		if (
			!valid(output) ||
			output < 1 ||
			(!Array.isArray(input) && !(responses && typeof input === 'string'))
		)
			throw new Error()
		const outputReserve = output * outputFactor(body.model, options)
		if (!valid(outputReserve)) throw new Error()
		const fields: string[] = []
		const images: string[] = []
		function collect(
			value: unknown,
			level: 'body' | 'messages' | 'parts' | 'field' = 'field',
		) {
			if (Array.isArray(value)) {
				for (const item of value) collect(item, level)
			} else if (value && typeof value === 'object') {
				if (level === 'parts' || (responses && level === 'messages')) {
					const data = imagePartData(object(value))
					if (data !== undefined) {
						images.push(data)
						return
					}
				}
				for (const [key, item] of Object.entries(value)) {
					fields.push(key)
					collect(
						item,
						level === 'body' && key === inputKey
							? 'messages'
							: (level === 'messages' || level === 'parts') &&
									(key === 'content' || (responses && key === 'output')) &&
									Array.isArray(item)
								? 'parts'
								: 'field',
					)
				}
			} else {
				fields.push(String(value))
			}
		}
		collect(body, 'body')
		const api: VisionApi = path.endsWith('/messages') ? 'anthropic' : 'openai'
		const flat = billingFor(body.model, options).visionTokensPerImage
		let vision = 0
		for (const data of images) vision += await reserveImage(data, api, flat)
		const tokens = reserveTokenFields(fields, outputReserve) + vision
		if (!valid(tokens)) throw new Error()
		return { tokens, images: 0 }
	} catch (error) {
		if (error instanceof SpendBudgetError) throw error
		throw new SpendBudgetError('无法核算此模型请求的预算')
	}
}

export function isResponsesTerminal(type: unknown) {
	return (
		type === 'response.completed' ||
		type === 'response.incomplete' ||
		type === 'response.failed'
	)
}
