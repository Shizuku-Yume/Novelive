import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import '../../fixtures/cassettes/style-library/fixture'
import { syntheticProvider } from '../../fixtures/cassettes/style-library/provider'

// Serve the repository's existing style-library cassette author on loopback.
// The real creator owns the full analysis, cancellation and image pipeline.
export async function withStyleProvider(
	run: (
		url: string,
		controls: {
			hold: boolean
			refuse: boolean
			loseImage: boolean
			imageRequests: number
		},
	) => Promise<void>,
) {
	const controls = {
		hold: false,
		refuse: false,
		loseImage: false,
		imageRequests: 0,
	}
	const reply = syntheticProvider()
	const errors: Error[] = []
	const server = createServer(async (req, res) => {
		try {
			if (req.method !== 'POST' || !req.url?.startsWith('/v1/')) {
				res.writeHead(404).end()
				return
			}
			const bytes = await buffer(req)
			if (req.url.includes('/images/')) {
				controls.imageRequests++
				if (controls.loseImage) {
					res.destroy()
					return
				}
			}
			while (controls.hold && !res.destroyed)
				await new Promise((resolve) => setTimeout(resolve, 25))
			if (res.destroyed) return
			if (controls.refuse) {
				res.writeHead(400, { 'content-type': 'application/json' }).end(
					JSON.stringify({
						error: { code: 'invalid_image', message: '图片无法分类' },
					}),
				)
				return
			}
			const response = await reply('https://relay.invalid' + req.url, {
				method: 'POST',
				headers: {
					'content-type': req.headers['content-type'] ?? 'application/json',
				},
				body: new Uint8Array(bytes),
			})
			res.writeHead(response.status, Object.fromEntries(response.headers))
			res.end(Buffer.from(await response.arrayBuffer()))
		} catch (reason) {
			const error = reason instanceof Error ? reason : new Error(String(reason))
			errors.push(error)
			res.destroy(error)
		}
	})
	server.listen(0, '127.0.0.1')
	try {
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('No local model port')
		await run('http://127.0.0.1:' + address.port, controls)
		if (errors.length)
			throw new AggregateError(errors, 'Offline style provider')
	} finally {
		controls.hold = false
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
	}
}
