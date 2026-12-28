// 在本地 W4 提供方收到文字请求后暂不响应。让测试能操作真实的在途制作，
// 不改 creator、不接管 IPC；尤其不能在出图已请求后重复发起相同画面的请求。
import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect, type Page } from '@playwright/test'
import sharp from 'sharp'
import { configureCrew } from './studio'

export async function holdTurn(page: Page, upstream: string) {
	const release = Promise.withResolvers<void>()
	const requests: string[] = []
	const errors: unknown[] = []
	let doubleNextImage = false
	const proxy = createServer(async (req, res) => {
		try {
			const body = await buffer(req)
			if (req.url?.endsWith('/chat/completions')) {
				requests.push(body.toString())
				if (requests.length === 1) await release.promise
			}
			if (res.destroyed) return
			const response = await fetch(upstream + req.url, {
				method: 'POST',
				headers: {
					'content-type': req.headers['content-type'] ?? 'application/json',
				},
				body: new Uint8Array(body),
				redirect: 'error',
			})
			res.writeHead(response.status, {
				'content-type':
					response.headers.get('content-type') ?? 'application/json',
			})
			if (doubleNextImage && req.url?.includes('/images/') && response.ok) {
				doubleNextImage = false
				const result = (await response.json()) as {
					data: { b64_json: string }[]
				}
				const other = await sharp(
					Buffer.from(result.data[0].b64_json, 'base64'),
				)
					.negate({ alpha: false })
					.png()
					.toBuffer()
				result.data.push({ b64_json: other.toString('base64') })
				res.end(JSON.stringify(result))
			} else res.end(Buffer.from(await response.arrayBuffer()))
		} catch (cause) {
			errors.push(cause)
			res.destroy()
		}
	})
	proxy.listen(0, '127.0.0.1')
	await once(proxy, 'listening')
	const address = proxy.address()
	if (!address || typeof address === 'string') throw new Error('离线服务未启动')
	await configureCrew(page, 'http://127.0.0.1:' + address.port)
	return {
		requests,
		returnTwoImages() {
			doubleNextImage = true
		},
		wait: () => expect.poll(() => requests.length).toBeGreaterThan(0),
		release: () => release.resolve(),
		async close() {
			release.resolve()
			await proxy[Symbol.asyncDispose]()
			expect(errors).toEqual([])
		},
	}
}
