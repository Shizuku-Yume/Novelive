import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { isFsError } from '../fs-error'
import { reserveTokenFields } from './reservation'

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

const valid = (value: unknown): value is number =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function definiteRejection(status: number) {
	return status >= 400 && status < 500 && status !== 408 && status !== 409
}

function cap(value: number, name: string) {
	if (!valid(value))
		throw new SpendBudgetError(`请设置有效的 ${name}（非负整数）`)
	return value
}

function object(value: unknown): Record<string, unknown> {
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

function softTokenLimit(tokenCap: number, fraction = 0.8) {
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

function totalUsage(value: unknown) {
	const usage = object(value)
	const input = usage.prompt_tokens ?? usage.input_tokens
	const output = usage.completion_tokens ?? usage.output_tokens
	const total =
		usage.total_tokens ??
		(valid(input) && valid(output) ? input + output : undefined)
	return valid(total) && total > 0 ? total : undefined
}

export function requestedOutputTokens(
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

function observeUsage(response: Response, settle: (tokens: number) => void) {
	if (!response.body) return response
	let pending = ''
	let anthropicInput: number | undefined
	let anthropicOutput: number | undefined
	const decoder = new TextDecoder()
	function line(text: string) {
		if (!text.startsWith('data:')) return
		const data = text.slice(5).trim()
		if (data === '[DONE]') return
		// Usage observation is a side-channel: the bytes pass through to the
		// consumer untouched. A non-JSON data line (proxy-injected text,
		// keep-alive payloads) carries no usage sample, so the line is skipped.
		// Only JSON syntax errors narrow to a skip — anything else (programming
		// errors in the extraction below) propagates.
		let row: Record<string, unknown>
		try {
			row = object(JSON.parse(data))
		} catch (error) {
			if (error instanceof SyntaxError) return
			throw error
		}
		const usage = totalUsage(row.usage)
		if (usage !== undefined) settle(usage)
		if (isResponsesTerminal(row.type)) {
			const total = totalUsage(object(row.response).usage)
			if (total !== undefined) settle(total)
		}
		if (row.type === 'message_start') {
			const usage = object(object(row.message).usage)
			const parts = [
				usage.input_tokens,
				usage.cache_read_input_tokens ?? 0,
				usage.cache_creation_input_tokens ?? 0,
			]
			if (parts.every(valid))
				anthropicInput = parts.reduce((sum, part) => sum + part, 0)
		}
		if (row.type === 'message_delta') {
			const output = object(row.usage).output_tokens
			if (valid(output)) anthropicOutput = output
		}
		if (
			(row.type === 'message_stop' ||
				(row.type === 'message_delta' &&
					typeof object(row.delta).stop_reason === 'string')) &&
			anthropicInput !== undefined &&
			anthropicOutput !== undefined
		) {
			const total = anthropicInput + anthropicOutput
			if (valid(total) && total > 0) settle(total)
		}
	}
	const stream = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				pending += decoder.decode(chunk, { stream: true })
				const lines = pending.split('\n')
				pending = lines.pop() ?? ''
				for (const text of lines) line(text)
				controller.enqueue(chunk)
			},
			flush() {
				line(pending + decoder.decode())
			},
		}),
	)
	return new Response(stream, {
		status: response.status,
		headers: response.headers,
	})
}

function spendLedger(database: DatabaseSync) {
	database.exec(`CREATE TABLE IF NOT EXISTS spend_reservation (
		id INTEGER PRIMARY KEY,
		tokens INTEGER NOT NULL,
		images INTEGER NOT NULL,
		actual_tokens INTEGER,
		actual_images INTEGER,
		run_id TEXT
	) STRICT`)
	if (
		!database
			.prepare(
				"SELECT 1 FROM pragma_table_info('spend_reservation') WHERE name = 'run_id'",
			)
			.get()
	)
		database.exec('ALTER TABLE spend_reservation ADD COLUMN run_id TEXT')
}

function includeLegacyReservations(
	database: DatabaseSync,
	runId: string | null,
	usageCsv: string | undefined,
) {
	const csv = usageCsv
	if (
		!runId ||
		!database
			.prepare('SELECT 1 FROM spend_reservation WHERE run_id IS NULL LIMIT 1')
			.get()
	)
		return false
	database.exec(
		'CREATE TABLE IF NOT EXISTS spend_window (run_id TEXT PRIMARY KEY, include_legacy INTEGER NOT NULL) STRICT',
	)
	const selection = database.prepare(
		'SELECT include_legacy FROM spend_window WHERE run_id = ?',
	)
	const previous = selection.get(runId)
	if (previous) return previous.include_legacy === 1
	const includeLegacy = !csv || hasBillableUsage(csv)
	database
		.prepare('INSERT INTO spend_window VALUES (?, ?) ON CONFLICT DO NOTHING')
		.run(runId, Number(includeLegacy))
	return selection.get(runId)?.include_legacy === 1
}

function hasBillableUsage(csv: string) {
	try {
		return readFileSync(csv, 'utf8')
			.split(/\r?\n/)
			.some((line) => {
				const [tokens, images] = line.split(',').slice(3, 5)
				return Number(tokens) > 0 || Number(images) > 0
			})
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return false
		throw error
	}
}

function spendRunId(budget: RunBudget | undefined) {
	const csv = budget?.usageCsv
	return (
		budget?.runId ||
		(csv && createHash('sha256').update(resolve(csv)).digest('hex')) ||
		null
	)
}

const replayImageAdmissions = new Map<string, Map<string, number>>()
const inMemoryReplayAdmissions = new WeakMap<
	DatabaseSync,
	Map<string, number>
>()

function replayAdmissions(database: DatabaseSync, create = false) {
	const location = database.location()
	const existing = location
		? replayImageAdmissions.get(location)
		: inMemoryReplayAdmissions.get(database)
	if (existing || !create) return existing
	const windows = new Map<string, number>()
	if (location) replayImageAdmissions.set(location, windows)
	else inMemoryReplayAdmissions.set(database, windows)
	return windows
}

export async function noteReplayedImage(
	database: DatabaseSync,
	request: Request,
	response: Response,
	budget?: RunBudget,
) {
	const runId = spendRunId(budget)
	if (
		!runId ||
		request.method !== 'POST' ||
		!/\/images\/(generations|edits)\/?$/.test(new URL(request.url).pathname)
	)
		return
	// An ok replayed image response must carry valid JSON; a parse failure
	// means a corrupt cassette or response, and the error propagates to the
	// replay dispatch instead of falling back to the reserved image count.
	const actual = response.ok
		? returnedImageCount(await response.clone().json())
		: undefined
	const images = actual ?? (await quoteSpend(request, budget)).images
	const windows = replayAdmissions(database, true)
	windows?.set(runId, (windows.get(runId) ?? 0) + images)
}

export function chapterImageBudget(
	database: DatabaseSync,
	workId: string,
	budget?: RunBudget,
) {
	if (!budget) return
	const runId = spendRunId(budget)
	if (!runId) return
	const imageCap = cap(budget.images, 'images')
	spendLedger(database)
	const includeLegacy = includeLegacyReservations(
		database,
		runId,
		budget.usageCsv,
	)
	const { images } = database
		.prepare(
			'SELECT COALESCE(SUM(COALESCE(actual_images, images)), 0) AS images FROM spend_reservation WHERE run_id = ? OR (? AND run_id IS NULL)',
		)
		.get(runId, Number(includeLegacy)) as { images: number }
	const { chapters } = database
		.prepare(
			"SELECT COUNT(*) AS chapters FROM chapter WHERE work_id = ? AND user_state <> 'published'",
		)
		.get(workId) as { chapters: number }
	if (chapters)
		return Math.max(
			0,
			Math.floor(
				(imageCap -
					images -
					(replayAdmissions(database)?.get(runId) ?? 0) -
					5) /
					chapters,
			),
		)
}

function returnedImageCount(value: unknown) {
	const { data } = object(value)
	return Array.isArray(data)
		? data.filter((entry) => {
				const { b64_json, url } = object(entry)
				return (
					(typeof b64_json === 'string' && b64_json.length) ||
					(typeof url === 'string' && url.length)
				)
			}).length || undefined
		: undefined
}

type LiveImageSpend = { runId: string | null; done: Promise<void> }
const liveImageSpend = new Map<
	string | DatabaseSync,
	Map<number, LiveImageSpend>
>()

function trackImageSpend(
	database: DatabaseSync,
	id: number,
	runId: string | null,
) {
	const key = database.location() ?? database
	const live = liveImageSpend.get(key) ?? new Map<number, LiveImageSpend>()
	liveImageSpend.set(key, live)
	const done = Promise.withResolvers<void>()
	live.set(id, { runId, done: done.promise })
	return {
		[Symbol.dispose]() {
			live.delete(id)
			if (!live.size) liveImageSpend.delete(key)
			done.resolve()
		},
	}
}

async function waitForSettlement(live: LiveImageSpend[], signal: AbortSignal) {
	signal.throwIfAborted()
	const abort = Promise.withResolvers<never>()
	using _listener = addAbortListener(signal, () => abort.reject(signal.reason))
	await Promise.race([...live.map(({ done }) => done), abort.promise])
	signal.throwIfAborted()
}

export async function settledChapterImageBudget(
	database: DatabaseSync,
	workId: string,
	signal: AbortSignal,
	budget?: RunBudget,
) {
	if (!budget) return
	const runId = spendRunId(budget)
	if (!runId) return
	for (;;) {
		const live = Array.from(
			liveImageSpend.get(database.location() ?? database)?.values() ?? [],
		).filter((entry) => entry.runId === runId)
		if (!live.length) return chapterImageBudget(database, workId, budget)
		await waitForSettlement(live, signal)
	}
}

export function projectSpend(database: DatabaseSync, budget: RunBudget) {
	const runId = spendRunId(budget)
	const stopped = budget.stopped
	return async (
		request: Request,
		send: (
			request: Request,
			quote: Awaited<ReturnType<typeof quoteSpend>>,
		) => Promise<Response>,
	) => {
		const tokenCap = cap(budget.tokens, 'tokens')
		const imageCap = cap(budget.images, 'images')
		const softLimit = softTokenLimit(tokenCap, budget.softFraction)
		const quote = await quoteSpend(request, budget)
		const { tokens, images } = quote
		request.signal.throwIfAborted()
		spendLedger(database)
		const includeLegacy = includeLegacyReservations(
			database,
			runId,
			budget.usageCsv,
		)
		const reserve = database.prepare(`
			INSERT INTO spend_reservation (tokens, images, run_id)
			SELECT ?, ?, ? FROM (
				SELECT COALESCE(SUM(COALESCE(actual_tokens, tokens)), 0) AS used_tokens,
					COALESCE(SUM(COALESCE(actual_images, images)), 0) AS used_images
				FROM spend_reservation
				WHERE (? IS NULL OR run_id = ? OR (? AND run_id IS NULL))
			)
			WHERE used_tokens + ? <= ? AND used_images + ? <= ?
			RETURNING id
		`)
		const admit = () => {
			if (stopped?.()) throw new SpendBudgetError('本次运行已停止接受新请求')
			return reserve.get(
				tokens,
				images,
				runId,
				runId,
				runId,
				Number(includeLegacy),
				tokens,
				softLimit,
				images,
				imageCap,
			) as { id: number } | undefined
		}
		let row = admit()
		while (!row) {
			const live = images
				? Array.from(
						liveImageSpend.get(database.location() ?? database) ?? [],
					).filter(
						([, entry]) =>
							!runId ||
							entry.runId === runId ||
							(includeLegacy && entry.runId === null),
					)
				: []
			const fitsWithoutLive =
				live.length &&
				database
					.prepare(`
					SELECT COUNT(*) FROM spend_reservation
					WHERE (? IS NULL OR run_id = ? OR (? AND run_id IS NULL))
						AND id NOT IN (SELECT value FROM json_each(?))
					HAVING COALESCE(SUM(COALESCE(actual_tokens, tokens)), 0) + ? <= ?
						AND COALESCE(SUM(COALESCE(actual_images, images)), 0) + ? <= ?
				`)
					.get(
						runId,
						runId,
						Number(includeLegacy),
						JSON.stringify(live.map(([id]) => id)),
						tokens,
						softLimit,
						images,
						imageCap,
					)
			if (!fitsWithoutLive)
				throw new SpendBudgetError(
					`超出工程预算（软停止线 ${softLimit} tokens；硬上限 ${tokenCap} tokens / ${imageCap} 张图，含未核销预留）`,
				)
			await waitForSettlement(
				live.map(([, entry]) => entry),
				request.signal,
			)
			row = admit()
		}
		const { id } = row
		using _live = images ? trackImageSpend(database, id, runId) : undefined
		const settle = (
			actualTokens: number | null,
			actualImages: number | null,
		) => {
			database
				.prepare(`
				UPDATE spend_reservation SET actual_tokens = ?, actual_images = ?
				WHERE id = ?
			`)
				.run(actualTokens, actualImages, id)
		}
		let settledTokens: number | undefined
		const settleText = (actual: number) => {
			if (settledTokens === actual) return
			settle(actual, 0)
			settledTokens = actual
		}
		let response = await send(
			new Request(request, { redirect: 'error' }),
			quote,
		)
		const type = response.headers.get('content-type') ?? ''
		if (
			definiteRejection(response.status) &&
			!type.includes('text/event-stream')
		) {
			// The rejection body must be readable to know whether usage was
			// billed; a read failure propagates instead of leaving the
			// reservation unsettled.
			const completedBody = await response.clone().text()
			let body: Record<string, unknown> = {}
			try {
				body = object(JSON.parse(completedBody))
			} catch (error) {
				// A complete rejection can have an empty or plain-text body;
				// only that known shape means "no reported usage".
				if (!(error instanceof SyntaxError)) throw error
			}
			const actual =
				body.usage == null || object(body.usage).total_tokens === 0
					? 0
					: totalUsage(body.usage)
			if (images) settle(actual ?? null, returnedImageCount(body) ?? 0)
			else if (actual !== undefined) settleText(actual)
		} else if (images && !response.ok) return response
		else if (!images && type.includes('text/event-stream'))
			response = observeUsage(response, settleText)
		else if (type.includes('json')) {
			let body: Record<string, unknown> | undefined
			try {
				body = object(await response.clone().json())
			} catch (error) {
				// The clone parse is observability, not consumption: on a corrupt
				// success body the caller's own parse of the original response
				// raises the error, so settlement is skipped (the reservation
				// stays at its reserved count) instead of the guard pre-empting
				// the consumer's error with a misclassified fetch failure.
				// Non-parse read failures propagate.
				if (!(error instanceof SyntaxError)) throw error
			}
			if (body !== undefined) {
				if (images) {
					if (Array.isArray(body.data)) {
						const tokens = totalUsage(body.usage)
						const count = returnedImageCount(body)
						settle(tokens ?? null, count ?? null)
					}
				} else {
					const actual = totalUsage(body.usage)
					if (actual !== undefined) settleText(actual)
				}
			}
		}
		return response
	}
}
