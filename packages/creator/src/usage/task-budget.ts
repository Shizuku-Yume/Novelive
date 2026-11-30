import { inheritSpendGuard } from '../replay/index.js'
import {
	isResponsesTerminal,
	quoteSpend,
	SpendBudgetError,
	type SpendQuoteOptions,
} from './spend.js'

export type ModelPrice = {
	/** USD per 1,000,000 input tokens. */
	inputPerMillion: number
	/** USD per 1,000,000 output tokens. */
	outputPerMillion: number
	/** Optional USD per generated/edited image. */
	imageUsd?: number
}

export type TaskBudgetLimits = {
	/** Hard cap on total model requests across parent + all sub-agents (default 60). */
	maxRequests?: number
	/** Hard cap on total tokens (settled actual + in-flight reserved; default 1_000_000). */
	maxTokens?: number
	/** Hard cap on total generated/edited images (default 20). */
	maxImages?: number
	/**
	 * Optional hard cap on USD spend. Only charged for models with known
	 * `pricing`; when a model's price is unknown, resource units (`maxRequests`,
	 * `maxTokens`, `maxImages`) still strictly bound the task.
	 */
	maxCostUsd?: number
	/** Optional per-model pricing table for USD cost tracking. */
	pricing?: Readonly<Record<string, ModelPrice>>
	/**
	 * Explicit per-model billing declarations for reservation quoting (see
	 * `SpendModelBilling` in `./spend.js`); the per-`wrapFetch` billing of the
	 * selected model merges over these entries per model id, and undeclared
	 * models are billed by the generic rules.
	 */
	modelBilling?: SpendQuoteOptions['modelBilling']
}

export const defaultChatTaskBudget = {
	maxRequests: 60,
	maxTokens: 1_000_000,
	maxImages: 20,
} as const

export type TaskBudgetSnapshot = {
	requests: number
	tokens: number
	images: number
	costUsd: number
	costPriced: boolean
	limits: {
		maxRequests: number
		maxTokens: number
		maxImages: number
		maxCostUsd?: number
	}
	exhausted: boolean
	exhaustedReason?: string
}

export class TaskBudgetError extends SpendBudgetError {}

export type TaskBudgetCheckOptions = {
	/**
	 * Number of request slots to keep in reserve for the parent controller
	 * (e.g. `1` for subagents so they cannot consume the controller's final reply slot).
	 */
	reserveRequests?: number
	/**
	 * Billing inputs of the selected model for requests through this wrapper
	 * — production resolves the model's catalog declaration and passes it
	 * here. Entries of `billing` merge over `modelBilling` from
	 * `TaskBudgetLimits` (most specific wins).
	 */
	billing?: SpendQuoteOptions
}

export type TaskBudget = {
	/** Check whether the task still has headroom to start another call/sub-agent. */
	canStart(
		options?: TaskBudgetCheckOptions,
	): { ok: true } | { ok: false; reason: string }
	/** Current accounting snapshot (settled + active reservations). */
	snapshot(): TaskBudgetSnapshot
	/**
	 * Wrap a `fetch` function so every outbound model call (parent controller
	 * and every sub-agent) reserves against and settles into this shared budget.
	 */
	wrapFetch(
		fetch: typeof globalThis.fetch,
		options?: TaskBudgetCheckOptions,
	): typeof globalThis.fetch
}

type Reservation = {
	reservedTokens: number
	reservedImages: number
	reservedCostUsd: number
	actualTokens?: number
	actualImages?: number
	actualCostUsd?: number
	model?: string
}

type ParsedUsage = {
	input: number
	output: number
	total: number
}

const isNonNegInt = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function asObject(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
}

function parseUsage(value: unknown): ParsedUsage | undefined {
	const usage = asObject(value)
	const inputRaw = usage.prompt_tokens ?? usage.input_tokens
	const outputRaw = usage.completion_tokens ?? usage.output_tokens
	const totalRaw = usage.total_tokens
	const input = isNonNegInt(inputRaw) ? inputRaw : 0
	const output = isNonNegInt(outputRaw) ? outputRaw : 0
	const total = isNonNegInt(totalRaw) ? totalRaw : input + output
	if (total <= 0) return undefined
	return { input, output, total }
}

function observeStreamUsage(
	response: Response,
	onUsage: (usage: ParsedUsage) => void,
): Response {
	if (!response.body) return response
	let pending = ''
	let anthropicInput: number | undefined
	let anthropicOutput: number | undefined
	const decoder = new TextDecoder()
	const handleLine = (line: string) => {
		if (!line.startsWith('data:')) return
		const data = line.slice(5).trim()
		if (data === '[DONE]') return
		// Usage observation is a side-channel: the bytes pass through to the
		// consumer untouched. A non-JSON data line (proxy-injected text,
		// keep-alive payloads) carries no usage sample, so the line is skipped.
		// Only JSON syntax errors narrow to a skip — anything else (programming
		// errors in the extraction below) propagates.
		let row: Record<string, unknown>
		try {
			row = asObject(JSON.parse(data))
		} catch (error) {
			if (error instanceof SyntaxError) return
			throw error
		}
		const direct = parseUsage(row.usage)
		if (direct) onUsage(direct)
		if (isResponsesTerminal(row.type)) {
			const terminal = parseUsage(asObject(row.response).usage)
			if (terminal) onUsage(terminal)
		}
		if (row.type === 'message_start') {
			const usage = asObject(asObject(row.message).usage)
			const parts = [
				usage.input_tokens,
				usage.cache_read_input_tokens ?? 0,
				usage.cache_creation_input_tokens ?? 0,
			]
			if (parts.every(isNonNegInt))
				anthropicInput = parts.reduce((sum, part) => sum + part, 0)
		}
		if (row.type === 'message_delta') {
			const out = asObject(row.usage).output_tokens
			if (isNonNegInt(out)) anthropicOutput = out
		}
		if (
			(row.type === 'message_stop' ||
				(row.type === 'message_delta' &&
					typeof asObject(row.delta).stop_reason === 'string')) &&
			anthropicInput !== undefined &&
			anthropicOutput !== undefined
		) {
			const total = anthropicInput + anthropicOutput
			if (total > 0)
				onUsage({ input: anthropicInput, output: anthropicOutput, total })
		}
	}
	const stream = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				pending += decoder.decode(chunk, { stream: true })
				const lines = pending.split('\n')
				pending = lines.pop() ?? ''
				for (const line of lines) handleLine(line)
				controller.enqueue(chunk)
			},
			flush() {
				handleLine(pending + decoder.decode())
			},
		}),
	)
	return new Response(stream, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	})
}
/**
 * Combines the task-level billing table with the billing inputs of one
 * wrapper's selected model: the per-wrapper declaration is more specific and
 * wins per model id; `imageTokenReserve` likewise prefers the wrapper value.
 */
function mergeQuoteOptions(
	limitBilling: SpendQuoteOptions['modelBilling'],
	wrapper: SpendQuoteOptions | undefined,
): SpendQuoteOptions | undefined {
	if (!limitBilling && !wrapper) return undefined
	const modelBilling =
		limitBilling || wrapper?.modelBilling
			? { ...limitBilling, ...wrapper?.modelBilling }
			: undefined
	return {
		...(modelBilling ? { modelBilling } : {}),
		...(wrapper?.imageTokenReserve !== undefined
			? { imageTokenReserve: wrapper.imageTokenReserve }
			: {}),
	}
}

async function quoteRequest(
	request: Request,
	options?: SpendQuoteOptions,
): Promise<{
	tokens: number
	images: number
	model?: string
}> {
	// No fallback estimation: `quoteSpend` (the `reserveTokenFields` tokenizer
	// estimate) is the single token estimator. A request it cannot quote throws
	// `SpendBudgetError` instead of being silently estimated.
	const quoted = await quoteSpend(request, options)
	let model: string | undefined
	if ((request.headers.get('content-type') ?? '').includes('json')) {
		// After a successful quote a JSON content-type body is known-valid JSON:
		// `quoteSpend` itself parsed it while quoting. A parse failure here means
		// a corrupt request body and propagates.
		const body = asObject(JSON.parse(await request.clone().text()))
		if (typeof body.model === 'string' && body.model) model = body.model
	}
	return { tokens: quoted.tokens, images: quoted.images, model }
}

function estimateCostUsd(
	price: ModelPrice | undefined,
	tokens: number,
	images: number,
	inputTokens?: number,
	outputTokens?: number,
): number | undefined {
	if (!price) return undefined
	const textCost =
		inputTokens !== undefined && outputTokens !== undefined
			? (inputTokens * price.inputPerMillion +
					outputTokens * price.outputPerMillion) /
				1_000_000
			: (tokens * Math.max(price.inputPerMillion, price.outputPerMillion)) /
				1_000_000
	const imageCost = images * (price.imageUsd ?? 0)
	return textCost + imageCost
}

function returnedImageCount(value: unknown): number | undefined {
	const { data } = asObject(value)
	if (!Array.isArray(data)) return undefined
	const count = data.filter((entry) => {
		const { b64_json, url } = asObject(entry)
		return (
			(typeof b64_json === 'string' && b64_json.length > 0) ||
			(typeof url === 'string' && url.length > 0)
		)
	}).length
	return count > 0 ? count : undefined
}

/**
 * Shared in-memory budget for one logical parent task and all of its child
 * calls (e.g., a chat controller run and every sub-agent it spawns). Reserves
 * before each outbound request and settles actual usage from SSE/JSON
 * responses, bounding requests, tokens, images, and optional USD cost.
 */
export function createTaskBudget(limits: TaskBudgetLimits = {}): TaskBudget {
	const maxRequests = limits.maxRequests ?? defaultChatTaskBudget.maxRequests
	const maxTokens = limits.maxTokens ?? defaultChatTaskBudget.maxTokens
	const maxImages = limits.maxImages ?? defaultChatTaskBudget.maxImages
	const maxCostUsd = limits.maxCostUsd
	const pricing = limits.pricing
	const limitBilling = limits.modelBilling

	if (!isNonNegInt(maxRequests))
		throw new TaskBudgetError(`请设置有效的 maxRequests（非负整数）`)
	if (!isNonNegInt(maxTokens))
		throw new TaskBudgetError(`请设置有效的 maxTokens（非负整数）`)
	if (!isNonNegInt(maxImages))
		throw new TaskBudgetError(`请设置有效的 maxImages（非负整数）`)
	if (
		maxCostUsd !== undefined &&
		(typeof maxCostUsd !== 'number' ||
			!Number.isFinite(maxCostUsd) ||
			maxCostUsd < 0)
	)
		throw new TaskBudgetError(`请设置有效的 maxCostUsd（非负数）`)

	const reservations: Reservation[] = []
	let costPriced = true

	const totals = () => {
		let tokens = 0
		let images = 0
		let costUsd = 0
		for (const r of reservations) {
			tokens += r.actualTokens ?? r.reservedTokens
			images += r.actualImages ?? r.reservedImages
			costUsd += r.actualCostUsd ?? r.reservedCostUsd
		}
		return {
			requests: reservations.length,
			tokens,
			images,
			costUsd,
		}
	}

	const checkExhausted = (reserveRequests = 0): string | undefined => {
		const used = totals()
		const reserve = Math.max(0, Math.floor(reserveRequests))
		if (used.requests + reserve >= maxRequests)
			return reserve > 0
				? `任务请求预算需为父任务回复保留 ${reserve} 次（已用 ${used.requests}/${maxRequests} 次请求）`
				: `任务请求预算已耗尽（${used.requests}/${maxRequests} 次请求）`
		if (used.tokens >= maxTokens)
			return `任务 Token 预算已耗尽（${used.tokens}/${maxTokens} tokens）`
		if (maxCostUsd !== undefined && used.costUsd >= maxCostUsd)
			return `任务费用预算已耗尽（$${used.costUsd.toFixed(4)}/$${maxCostUsd.toFixed(4)}）`
		return undefined
	}

	return {
		canStart(options?: TaskBudgetCheckOptions) {
			const reason = checkExhausted(options?.reserveRequests ?? 0)
			return reason ? { ok: false, reason } : { ok: true }
		},

		snapshot(): TaskBudgetSnapshot {
			const used = totals()
			const reason = checkExhausted()
			return {
				...used,
				costPriced,
				limits: {
					maxRequests,
					maxTokens,
					maxImages,
					...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
				},
				exhausted: reason !== undefined,
				...(reason !== undefined ? { exhaustedReason: reason } : {}),
			}
		},

		wrapFetch(
			baseFetch: typeof globalThis.fetch,
			options?: TaskBudgetCheckOptions,
		): typeof globalThis.fetch {
			const reserve = Math.max(0, Math.floor(options?.reserveRequests ?? 0))
			const quoteOptions = mergeQuoteOptions(limitBilling, options?.billing)
			const wrapped: typeof globalThis.fetch = async (input, init) => {
				const request = new Request(input, init)
				const signal = init?.signal ?? request.signal
				signal?.throwIfAborted()

				const quote = await quoteRequest(request, quoteOptions)
				signal?.throwIfAborted()

				const price = quote.model ? pricing?.[quote.model] : undefined
				const reservedCost = estimateCostUsd(price, quote.tokens, quote.images)
				if (reservedCost === undefined) costPriced = false

				const used = totals()
				if (used.requests + 1 + reserve > maxRequests) {
					const reason =
						reserve > 0
							? `任务请求预算需为父任务回复保留 ${reserve} 次（${used.requests + 1 + reserve} > ${maxRequests} 次请求）`
							: `超出任务请求预算上限（${used.requests + 1} > ${maxRequests} 次请求）`
					throw new TaskBudgetError(reason)
				}
				if (used.tokens + quote.tokens > maxTokens) {
					const reason = `超出任务 Token 预算上限（${used.tokens + quote.tokens} > ${maxTokens} tokens，含未核销预留）`
					throw new TaskBudgetError(reason)
				}
				if (used.images + quote.images > maxImages) {
					const reason = `超出任务图片预算上限（${used.images + quote.images} > ${maxImages} 张图）`
					throw new TaskBudgetError(reason)
				}
				if (
					maxCostUsd !== undefined &&
					reservedCost !== undefined &&
					used.costUsd + reservedCost > maxCostUsd
				) {
					const reason = `超出任务费用预算上限（$${(used.costUsd + reservedCost).toFixed(4)} > $${maxCostUsd.toFixed(4)}）`
					throw new TaskBudgetError(reason)
				}

				const reservation: Reservation = {
					reservedTokens: quote.tokens,
					reservedImages: quote.images,
					reservedCostUsd: reservedCost ?? 0,
					model: quote.model,
				}
				reservations.push(reservation)

				const settleUsage = (usage: ParsedUsage) => {
					reservation.actualTokens = usage.total
					reservation.actualImages = 0
					const actualCost = estimateCostUsd(
						price,
						usage.total,
						0,
						usage.input,
						usage.output,
					)
					if (actualCost !== undefined) reservation.actualCostUsd = actualCost
				}

				const response = await baseFetch(request, init)

				const contentType = response.headers.get('content-type') ?? ''

				if (
					response.status >= 400 &&
					response.status < 500 &&
					response.status !== 408 &&
					response.status !== 409 &&
					!contentType.includes('text/event-stream')
				) {
					if (contentType.includes('json')) {
						let body: Record<string, unknown> = {}
						try {
							body = asObject(await response.clone().json())
						} catch (error) {
							// A definite rejection can carry an empty or non-JSON error
							// page; only that known shape means "no reported usage".
							// Stream/read failures propagate.
							if (!(error instanceof SyntaxError)) throw error
						}
						const usage = parseUsage(body.usage)
						if (usage) {
							settleUsage(usage)
							return response
						}
					}
					reservation.actualTokens = 0
					reservation.actualImages = 0
					reservation.actualCostUsd = 0
					return response
				}

				if (quote.images === 0 && contentType.includes('text/event-stream')) {
					return observeStreamUsage(response, settleUsage)
				}

				if (contentType.includes('json')) {
					const parseBody = async () => {
						try {
							return asObject(await response.clone().json())
						} catch (error) {
							// The clone parse is observability, not consumption: on a
							// corrupt success body the caller's own parse of the original
							// response raises the error, so settlement is skipped (the
							// reservation stays at its reserved count) instead of the
							// guard pre-empting the consumer's error with a misclassified
							// fetch failure. Non-parse read failures propagate.
							if (!(error instanceof SyntaxError)) throw error
							return undefined
						}
					}
					const body = await parseBody()
					if (quote.images > 0) {
						const count = returnedImageCount(body)
						if (count !== undefined) {
							reservation.actualImages = count
							const usage = parseUsage(body?.usage)
							if (usage) reservation.actualTokens = usage.total
							const actualCost = estimateCostUsd(
								price,
								usage?.total ?? quote.tokens,
								count,
								usage?.input,
								usage?.output,
							)
							if (actualCost !== undefined)
								reservation.actualCostUsd = actualCost
						}
					} else {
						const usage = parseUsage(body?.usage)
						if (usage) settleUsage(usage)
					}
				}
				return response
			}
			return inheritSpendGuard(baseFetch, wrapped)
		},
	}
}
