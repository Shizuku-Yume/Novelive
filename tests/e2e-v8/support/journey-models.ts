import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import type { Page } from '@playwright/test'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import { isProducerUpdate } from '../../fixtures/crew-decisions'
import { textSse } from '../../fixtures/kernel-sse'
import { configureCrew } from './studio'

export const checks = [
	['check-context', '核对走廊上下文', '走廊描述与原文一致'],
	['check-rhythm', '核对句尾节奏', '句尾节奏一致'],
] as const

export async function checkpointModels(page: Page) {
	const offline = await startW4OfflineModelServer()
	const checked: { requirement: string; text: string; tools: string[] }[] = []
	const bridge = createServer(async (request, response) => {
		// 只代理离线 W4 的四个端点；独立自定义检查按真实网络请求返回合成结论。
		const path = request.url
		if (
			path !== '/v1/chat/completions' &&
			path !== '/v1/images/generations' &&
			path !== '/v1/images/edits' &&
			path !== '/v1/models'
		) {
			response.writeHead(404).end()
			return
		}
		const body = request.method === 'GET' ? undefined : await buffer(request)
		try {
			const command:
				| {
						messages: { content: unknown }[]
						tools?: { function: { name: string } }[]
				  }
				| undefined =
				path === '/v1/chat/completions' && body
					? JSON.parse(body.toString('utf8'))
					: undefined
			const latest = JSON.stringify(command?.messages.at(-1)?.content)
			const match = checks.find(([, requirement]) =>
				latest?.includes(`只读检查：${requirement}`),
			)
			let result: Response
			if (match && command) {
				checked.push({
					requirement: match[1],
					text: latest,
					tools: (command.tools ?? []).map((tool) => tool.function.name),
				})
				result = textSse({ verdict: 'pass', summary: match[2] })
			} else if (body && isProducerUpdate(body.toString('utf8'))) {
				result = textSse('首章停在这里等你。')
			} else {
				result = await fetch(offline.baseUrl + path, {
					method: request.method,
					headers: {
						'content-type':
							request.headers['content-type'] ?? 'application/json',
					},
					body: body && new Uint8Array(body),
					redirect: 'error',
				})
			}
			const data = Buffer.from(await result.arrayBuffer())
			response
				.writeHead(result.status, {
					'content-type':
						result.headers.get('content-type') ?? 'application/json',
				})
				.end(data)
		} catch (error) {
			response.destroy(
				error instanceof Error ? error : new Error(String(error)),
			)
			throw error
		}
	})
	async function close() {
		bridge.closeAllConnections()
		await bridge[Symbol.asyncDispose]()
		await offline.close()
	}
	try {
		bridge.listen(0, '127.0.0.1')
		await once(bridge, 'listening')
		const address = bridge.address()
		if (!address || typeof address === 'string')
			throw new Error('离线模型未绑定本地端口')
		await configureCrew(page, `http://127.0.0.1:${address.port}`)
		return { checked, requests: offline.requests, close }
	} catch (error) {
		await close()
		throw error
	}
}
