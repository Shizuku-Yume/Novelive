import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect } from '@playwright/test'
import sharp from 'sharp'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'

/** 失败场景让导演实际使用第二章插图，再由本地图片端点拒绝；重试、占位和发布走真实制作流程。 */
export async function withOfflineModels<T>(
	run: (urls: { text: string; image: string }) => Promise<T>,
	{ artwork, failCG }: { artwork?: boolean; failCG?: boolean },
): Promise<T> {
	const w4 = await startW4OfflineModelServer({
		requiredCG: failCG,
		smileChapter: 'ch0002',
	})
	// 视觉场景沿用 pictures.ts 的本地画稿。只改变离线模型的图片输出，不改真实生成、入库或发布链。
	let portraitIndex = 0
	const imagesForShots = artwork
		? await Promise.all(
				[
					'tide-bookshop',
					'awu-standing',
					'awu-candidate-2',
					'awu-candidate-3',
				].map(async (name, index) => {
					const file = await readFile(
						'tests/fixtures/pictures/' + name + '.webp',
					)
					const canvas = sharp(file)
					const frame = index
						? canvas
								.resize(708, 1280, {
									fit: 'contain',
									position: 'bottom',
									background: '#00000000',
								})
								.extend({
									top: 256,
									bottom: 0,
									left: 158,
									right: 158,
									background: '#00000000',
								})
						: canvas.resize(1920, 1080)
					return (await frame.png().toBuffer()).toString('base64')
				}),
			)
		: []
	let refused = 0
	let failure: Error | undefined
	const images = createServer(async (req, res) => {
		if (
			req.method !== 'POST' ||
			(req.url !== '/v1/images/generations' && req.url !== '/v1/images/edits')
		) {
			res.writeHead(404).end()
			return
		}
		try {
			const body = await buffer(req)
			if (body.includes('Draw a full scene illustration.')) {
				refused++
				res.writeHead(400, { 'content-type': 'application/json' })
				res.end(
					JSON.stringify({
						error: {
							code: 'invalid_image',
							message: '第二章插图生成失败，请重新绘制。',
						},
					}),
				)
				return
			}
			const response = await fetch(w4.baseUrl + req.url, {
				method: 'POST',
				headers: {
					'content-type': req.headers['content-type'] ?? 'application/json',
				},
				body: new Uint8Array(body),
				redirect: 'error',
			})
			res.writeHead(response.status, { 'content-type': 'application/json' })
			const data = Buffer.from(await response.arrayBuffer())
			if (artwork && response.ok) {
				const portrait = /1024x1536|base sprite|expression/.test(
					body.toString(),
				)
				const output = imagesForShots[portrait ? 1 + (portraitIndex++ % 3) : 0]
				res.end(
					JSON.stringify({
						created: Math.floor(Date.now() / 1000),
						data: [{ b64_json: output }],
					}),
				)
			} else res.end(data)
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error))
			res.destroy(failure)
		}
	})
	try {
		images.listen(0, '127.0.0.1')
		await once(images, 'listening')
		const address = images.address()
		if (!address || typeof address === 'string')
			throw new Error('无法获取离线图片服务端口')
		const result = await run({
			text: `${w4.baseUrl}/v1`,
			image: `http://127.0.0.1:${address.port}/v1`,
		})
		if (failure) throw failure
		if (failCG) expect(refused).toBeGreaterThan(0)
		else expect(refused).toBe(0)
		expect(w4.requests.map(({ roleHint }) => roleHint)).toEqual(
			expect.arrayContaining(['painter', 'image', 'art_supervisor']),
		)
		return result
	} finally {
		await Promise.all([images[Symbol.asyncDispose](), w4.close()])
	}
}
