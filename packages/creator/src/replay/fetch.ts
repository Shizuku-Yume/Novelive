import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Dispatcher } from 'undici'
import { isFsError } from '../fs-error'
import { quoteSpend } from '../infra/usage'
import {
	allowedHeaders,
	bodyLimit,
	enqueueCassetteFileOp,
	readCassetteBody,
	readCassetteRows,
} from './cassette'
import { corruptImage, replayBody, terminalSse } from './faults'
import { hash, requestIdentity } from './identity'
import type { ReplayOptions } from './types'

const spendGuardedFetches = new WeakSet<typeof globalThis.fetch>()
export function isSpendGuardedFetch(fetch: typeof globalThis.fetch) {
	return spendGuardedFetches.has(fetch)
}

export function inheritSpendGuard(
	source: typeof globalThis.fetch,
	wrapper: typeof globalThis.fetch,
) {
	if (isSpendGuardedFetch(source)) spendGuardedFetches.add(wrapper)
	return wrapper
}

function modeFromEnvironment() {
	const mode = process.env.NL_REPLAY
	if (!mode) return undefined
	if (mode === 'record' || mode === 'replay' || mode === 'strict') return mode
	throw new Error('Invalid NL_REPLAY mode')
}

export function createReplayFetch(
	options: ReplayOptions = {},
	positions = new Map<string, number>(),
): typeof globalThis.fetch {
	return replayFetch(options, positions)
}

function replayFetch(
	options: ReplayOptions,
	positions = new Map<string, number>(),
): typeof globalThis.fetch {
	const mode = options.mode ?? modeFromEnvironment()
	const send = options.fetch ?? globalThis.fetch
	const spend = options.spend
	// new Request(input, init) in dispatch() drops non-standard init fields like
	// undici's `dispatcher`; forward it explicitly so a custom download Agent
	// (e.g. imageDownloadUpstream's same-network agent) still applies.
	type WithDispatcher = RequestInit & { dispatcher?: Dispatcher }
	const sendWithDispatcher = (request: Request, init?: WithDispatcher) =>
		send(
			request,
			(init?.dispatcher ? { ...init, dispatcher: init.dispatcher } : init) as
				| RequestInit
				| undefined,
		)
	const sendAdmitted = (admitted: Request, init?: WithDispatcher) => {
		admitted.signal.throwIfAborted()
		return sendWithDispatcher(admitted, init)
	}
	const sendLive = (request: Request, init?: WithDispatcher) =>
		spend
			? spend(request, (admitted) => sendAdmitted(admitted, init))
			: sendWithDispatcher(request, init)
	if (!mode) {
		if (!spend) return send
		const upstream: typeof fetch = (input, init) =>
			sendLive(new Request(input, init))
		spendGuardedFetches.add(upstream)
		return upstream
	}
	const directory =
		options.directory ??
		process.env.NL_CASSETTE_DIR ??
		'tests/fixtures/cassettes'
	const index = join(directory, 'cassette.jsonl')
	const bodies = join(directory, 'cassette-files')
	async function store(
		identity: Awaited<ReturnType<typeof requestIdentity>>,
		response: Response,
		bytes: Buffer,
	) {
		const { scrub, restore: _restore, ...request } = identity
		const headers: Record<string, string> = {}
		for (const name of allowedHeaders) {
			const value = response.headers.get(name)
			if (value !== null) headers[name] = scrub(value)
		}
		const contentType = headers['content-type'] ?? ''
		if (
			!contentType ||
			/^(?:text\/|application\/(?:[\w.+-]*json|xml))/i.test(contentType)
		) {
			try {
				bytes = Buffer.from(
					scrub(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
				)
			} catch (error) {
				// Bytes that are not valid UTF-8 are stored unchanged.
				if (!(error instanceof TypeError)) throw error
			}
		}
		await mkdir(directory, { recursive: true })
		let body: { b64: string } | { sha: string }
		if (bytes.length > bodyLimit) {
			const sha = hash(bytes)
			await mkdir(bodies, { recursive: true })
			try {
				await writeFile(join(bodies, sha), bytes, { flag: 'wx' })
			} catch (error) {
				// A body file already written for the same checksum is reused.
				if (!isFsError(error, 'EEXIST')) throw error
			}
			body = { sha }
		} else {
			body = { b64: bytes.toString('base64') }
		}
		const row = {
			...request,
			status: response.status,
			headers,
			body,
			recordedAt: new Date().toISOString(),
			case: options.case ?? '',
			tags: options.tags ?? [],
		}
		await enqueueCassetteFileOp(index, () =>
			appendFile(index, `${JSON.stringify(row)}\n`),
		)
	}

	const dispatch: typeof fetch = async (input, init) => {
		const request = new Request(input, init)
		const rebindIds =
			options.rebindIds ?? process.env.NL_REPLAY_REBIND_IDS === '1'
		const identity = await requestIdentity(
			request,
			options.normalizeIds,
			rebindIds,
		)
		request.signal.throwIfAborted()
		const cursorKey = (source: string) => JSON.stringify([source, identity.key])
		const nextPosition = (source: string) => {
			const key = cursorKey(source)
			const position = positions.get(key) ?? 0
			positions.set(key, position + 1)
			return position
		}
		const reply = async (
			row: Awaited<ReturnType<typeof readCassetteRows>>[number],
			source: string,
		) => {
			if (options.fault === 'http500')
				return new Response('Replay HTTP 500', { status: 500 })
			let bytes: Uint8Array = await readCassetteBody(source, row.body)
			if (
				rebindIds &&
				/^(?:text\/|application\/(?:[\w.+-]*json|xml))/i.test(
					row.headers['content-type'] ?? '',
				)
			)
				bytes = Buffer.from(
					identity.restore(Buffer.from(bytes).toString('utf8')),
				)
			if (options.fault === 'bad-image') bytes = corruptImage(bytes)
			const stream =
				request.method === 'HEAD' || [204, 205, 304].includes(row.status)
					? null
					: replayBody(bytes, request.signal, options.fault, options.delayMs)
			const response = new Response(stream, {
				status: row.status,
				headers: row.headers,
			})
			await options.onReplay?.(request, response)
			return response
		}
		if (mode === 'record') {
			if (options.reuseRecorded) {
				const rows = (await readCassetteRows(index)).filter(
					(row) => row.key === identity.key && row.status < 300,
				)
				if (rows.length) {
					request.signal.throwIfAborted()
					const position = Math.min(nextPosition(directory), rows.length - 1)
					return reply(rows[position], directory)
				}
			}
			const recordSend = async (
				admitted: Request,
				quote?: Awaited<ReturnType<typeof quoteSpend>>,
			) => {
				if (options.usageCsv && admitted.method === 'POST') {
					const reservation = quote ?? (await quoteSpend(admitted))
					const body = admitted.headers
						.get('content-type')
						?.includes('application/json')
						? await admitted.clone().json()
						: {}
					await appendFile(
						options.usageCsv,
						`${new Date().toISOString().slice(0, 10)},${String(body.model ?? 'image').replaceAll(',', '')},1,${reservation.tokens},${reservation.images},cassette recording (reserved tokens and images)\n`,
					)
				}
				return spend
					? sendAdmitted(admitted, init)
					: sendWithDispatcher(admitted, init)
			}
			const response = await (spend
				? spend(request, recordSend)
				: recordSend(request))
			if (!response.body) {
				await store(identity, response, Buffer.alloc(0))
				return response
			}
			const isSse = /^text\/event-stream(?:[;\s]|$)/i.test(
				response.headers.get('content-type') ?? '',
			)
			const chunks: Buffer[] = []
			const reader = response.body.getReader()
			let cancelled = false
			let writing: Promise<void> | undefined
			const persist = (bytes: Buffer) =>
				(writing ??= store(identity, response, bytes))
			const stream = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						const { done, value } = await reader.read()
						if (cancelled) return
						if (done) {
							await persist(Buffer.concat(chunks))
							if (!cancelled) controller.close()
							return
						}
						chunks.push(Buffer.from(value))
						controller.enqueue(value)
					},
					async cancel(reason) {
						cancelled = true
						const bytes = isSse ? Buffer.concat(chunks) : undefined
						await Promise.all([
							reader.cancel(reason),
							writing ??
								(bytes && terminalSse(bytes) ? persist(bytes) : undefined),
						])
					},
				},
				{ highWaterMark: 0 },
			)
			return new Response(stream, {
				status: response.status,
				headers: response.headers,
			})
		}
		const rows = (await readCassetteRows(index)).filter(
			(row) =>
				row.key === identity.key &&
				(!options.reuseRecorded || row.status < 300) &&
				(mode !== 'replay' ||
					!options.ignoreRecordedFailures ||
					(row.status >= 200 && row.status < 300)),
		)
		if (rows.length === 0) {
			if (mode === 'strict') {
				if (process.env.CI || process.env.NL_REPLAY_MISSING_LOG) {
					const body = await request
						.clone()
						.json()
						.catch(() => undefined)
					const tools = Array.isArray(body?.tools)
						? body.tools.map((tool: unknown) => {
								const entry = tool as {
									name?: string
									function?: { name?: string }
								}
								return entry.function?.name ?? entry.name
							})
						: undefined
					console.error(
						'NOVELIVE_REPLAY_REQUEST',
						JSON.stringify({
							key: identity.key,
							method: identity.method,
							reqHash: identity.reqHash,
							path: new URL(request.url).pathname,
							model: body?.model,
							tools,
						}),
					)
				}
				const message = `Missing strict replay cassette: ${identity.method} ${identity.key} (${directory})`
				if (
					options.reportMissing !== false &&
					process.env.NL_REPLAY_MISSING_LOG
				)
					await appendFile(process.env.NL_REPLAY_MISSING_LOG, `${message}\n`)
				throw new Error(message)
			}
			return sendLive(request, init)
		}
		return reply(
			rows[Math.min(nextPosition(directory), rows.length - 1)],
			directory,
		)
	}
	if (spend && mode !== 'strict') spendGuardedFetches.add(dispatch)
	return dispatch
}
