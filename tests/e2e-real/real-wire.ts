import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
	createServer,
	request as http,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import { request as https } from 'node:https'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import type { CommandOutput, ProductionUsage } from '@novelive/creator/contract'
import {
	capture,
	checkRequests,
	firstParagraph,
	type Sent,
} from '../fixtures/v8-w2/recording'

/** 只有明确写在验收脚本里的失败原因可以出内存。 */
export class Blocked extends Error {}
export function requireFact(value: unknown, message: string): asserts value {
	if (!value) throw new Blocked(message)
}

const notes = '# 编剧备料（Writer notes）'
const pen = '# 编剧（Writer）'
const paths = new Set([
	'/v1/chat/completions',
	'/v1/images/generations',
	'/v1/images/edits',
])
type RecordOnWire = { sent: Sent; status?: number; complete: boolean }

// SDK 收到 [DONE] 就可能关闭连接，不必等 HTTP 尾块。只认完整的 SSE 终止事件。
function observeTerminal(reply: IncomingMessage, record: RecordOnWire) {
	let tail = ''
	reply.on('data', (chunk: Buffer) => {
		const text = tail + chunk.toString('latin1')
		tail = text.slice(-20)
		if (/(?:^|\n)data: ?\[DONE\]\r?\n\r?\n/.test(text)) record.complete = true
	})
}

// 捕获 W2 的同一份请求投影，但不留首段以外的正文或请求头原值。仅常量标志进入核对器。
function project(sent: Sent, opaque: (value: string) => string) {
	const { system, requestKey, ...fields } = sent
	return {
		...fields,
		requestKey: opaque(requestKey),
		system: [
			system?.startsWith(firstParagraph) ? firstParagraph : '',
			system?.includes(notes) ? notes : '',
			system?.includes(pen) ? pen : '',
		].join('\n'),
	}
}

export async function openWire(baseUrl: string, apiKey: string) {
	requireFact(URL.canParse(baseUrl) && apiKey, '缺少本机中转地址或凭据。')
	const target = new URL(baseUrl)
	requireFact(
		(target.protocol === 'https:' ||
			(target.protocol === 'http:' &&
				['127.0.0.1', '[::1]'].includes(target.hostname))) &&
			!target.username &&
			!target.password &&
			!target.hash &&
			!target.search &&
			target.pathname.endsWith('/v1'),
		'中转地址须为固定 HTTPS 接口或本机回环接口，不能含凭据、查询或片段。',
	)
	const send = target.protocol === 'https:' ? https : http
	const token = randomBytes(32).toString('hex')
	const salt = randomBytes(32)
	const opaque = (value: string) =>
		createHmac('sha256', salt).update(value).digest('hex')
	const records: RecordOnWire[] = []
	let pending = 0
	let fault: string | undefined
	const check = () => requireFact(!fault, fault ?? '转发异常。')
	const forward = async (input: IncomingMessage, output: ServerResponse) => {
		const path = input.url
		if (
			fault ||
			input.method !== 'POST' ||
			!path ||
			!paths.has(path) ||
			input.headers.authorization !== `Bearer ${token}`
		) {
			output.writeHead(403).end()
			return
		}
		pending++
		const controller = new AbortController()
		output.once('close', () => {
			if (!output.writableFinished) controller.abort()
		})
		let step = '请求身份、协议或模型请求体不符合 W2。'
		try {
			const type = input.headers['content-type']
			const key = path.includes('/images/')
				? 'x-client-request-id'
				: 'idempotency-key'
			const id = input.headers[key]
			requireFact(type && typeof id === 'string' && id, step)
			const body = await buffer(input)
			const headers = { 'content-type': type, [key]: id }
			const req = new Request(`http://127.0.0.1${path}`, {
				method: 'POST',
				headers,
				body: new Uint8Array(body),
			})
			const captured = await capture(req)
			if (captured.system?.includes(pen))
				requireFact(
					(await req.json()).messages[0]?.role === 'system',
					'落笔首条不是系统消息。',
				)
			const record: RecordOnWire = {
				sent: project(captured, opaque),
				complete: false,
			}
			// 不允许任意主机、跳转、重放或模拟结果。认证替换只发生在发往固定上游的这一跳。
			step = '上游连接或真实请求发送失败。'
			const upstream = send(target, {
				method: 'POST',
				path: target.pathname + path.slice(3),
				headers: {
					...headers,
					authorization: `Bearer ${apiKey}`,
					'content-length': body.length,
					'accept-encoding': 'identity',
					accept: input.headers.accept ?? '*/*',
				},
				signal: controller.signal,
			})
			upstream.once('finish', () => records.push(record))
			upstream.once('error', () => {
				// response 之后的异常由 pipeline 处理，之前的异常由 once(..., 'response') 处理。
				if (!output.writableFinished) controller.abort()
			})
			const received = once(upstream, 'response')
			upstream.end(body)
			const [reply] = (await received) as [IncomingMessage]
			record.status = reply.statusCode
			step = '中转返回重定向或无效状态。'
			requireFact(
				reply.statusCode && (reply.statusCode < 300 || reply.statusCode >= 400),
				step,
			)
			for (const name of [
				'content-type',
				'content-encoding',
				'x-request-id',
				'request-id',
				'retry-after',
			]) {
				const value = reply.headers[name]
				if (value !== undefined) output.setHeader(name, value)
			}
			output.writeHead(reply.statusCode)
			step = '上游响应未完整送回创作端。'
			if (reply.headers['content-type']?.startsWith('text/event-stream'))
				observeTerminal(reply, record)
			try {
				await pipeline(reply, output, { signal: controller.signal })
				record.complete = true
			} catch (error) {
				if (!record.complete || !output.destroyed) throw error
			}
		} catch (error) {
			const code = error instanceof Error && 'code' in error ? error.code : null
			const reason =
				code === 'ABORT_ERR'
					? '创作端已关闭请求。'
					: code === 'ECONNRESET'
						? '上游连接被重置。'
						: code === 'ETIMEDOUT'
							? '上游连接超时。'
							: ''
			fault ??= error instanceof Blocked ? error.message : step + reason
			controller.abort()
			output.destroy()
		} finally {
			pending--
		}
	}
	const server = createServer((input, output) => {
		void forward(input, output)
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	requireFact(
		address && typeof address !== 'string' && address.address === '127.0.0.1',
		'验收转发端口未绑定回环。',
	)
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		token,
		check,
		get count() {
			return records.length
		},
		get pending() {
			return pending
		},
		get writing() {
			return records.some(
				({ sent }) =>
					sent.system?.includes(notes) || sent.system?.includes(pen),
			)
		},
		report(usage?: CommandOutput<'usage.list'>) {
			const rows = new Map(
				usage?.records.map(({ usage }) => [opaque(usage.requestKey), usage]),
			)
			return {
				totals: usage?.totals,
				requests: records.map(({ sent, status, complete }, index) => {
					const row = rows.get(sent.requestKey)
					const writing = sent.system?.includes(pen)
					const prep = sent.system?.includes(notes)
					return {
						ordinal: index + 1,
						status,
						complete,
						kind: sent.kind,
						round: writing ? '落笔' : prep ? '备料' : undefined,
						...(writing || prep
							? {
									toolsPresent: Object.hasOwn(sent, 'tools'),
									toolCount: sent.tools?.length,
									hasSourceRead: sent.tools?.includes('source_read'),
									presetFirst: sent.system?.startsWith(firstParagraph),
									temperature: sent.temperature,
									topP: sent.topP,
								}
							: {}),
						matched:
							row !== undefined &&
							row.model === sent.model &&
							row.kind === sent.kind,
						usage: row && {
							role: row.role,
							requestCount: row.requestCount,
							imageCount: row.imageCount,
							inputTokens: row.inputTokens,
							outputTokens: row.outputTokens,
							cacheReadTokens: row.cacheReadTokens,
							cacheWriteTokens: row.cacheWriteTokens,
							origin: row.origin,
						},
					}
				}),
			}
		},
		verify(usage: CommandOutput<'usage.list'>) {
			check()
			requireFact(
				pending === 0 && records.every((r) => r.complete),
				'仍有未完成的实际请求。',
			)
			requireFact(
				!usage.unreadableProjects.length &&
					usage.totals.requestCount === records.length,
				'实际出网次数与创作端用量总数不一致。',
			)
			const billed: ProductionUsage[] = usage.records.map(({ usage }) => ({
				...usage,
				requestKey: opaque(usage.requestKey),
			}))
			try {
				checkRequests(
					records.map((r) => r.sent),
					billed,
				)
			} catch {
				// Vitest 的失败信息可能含模型、请求身份或原始字段，不能转交给 Playwright。
				throw new Blocked(
					'W2 实际请求核对失败：逐笔用量、图像、备料只读、落笔无工具、预设首段或模型默认参数不符。',
				)
			}
		},
		async close() {
			const closing = server[Symbol.asyncDispose]()
			server.closeAllConnections()
			await closing
		},
	}
}
export type Wire = Awaited<ReturnType<typeof openWire>>
