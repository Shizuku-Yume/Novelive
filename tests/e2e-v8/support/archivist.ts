import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, type Page } from '@playwright/test'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { callCreator } from './project'
import { configureCrew } from './studio'

export async function withArchivist(
	page: Page,
	workId: string,
	importId: string,
	run: (
		write: (
			collection: string,
			entry: { id: string } & Record<string, unknown>,
		) => Promise<void>,
	) => Promise<void>,
) {
	return withToolSession(
		page,
		workId,
		{ role: 'archivist', anchorKind: 'import', anchorId: importId },
		async (turn) => {
			await run((collection, entry) =>
				turn('bible_write', { collection, entry }, entry.id),
			)
		},
	)
}

export async function withToolSession(
	page: Page,
	workId: string,
	target:
		| { role: 'archivist'; anchorKind: 'import'; anchorId: string }
		| {
				role: 'reviewer' | 'director'
				anchorKind: 'chapter'
				anchorId: string
		  },
	run: (
		turn: (tool: string, args: unknown, subject: string) => Promise<void>,
	) => Promise<void>,
) {
	const replies: Response[] = []
	const server = createServer(async (req, res) => {
		req.resume()
		const next = replies.shift()
		if (!next) {
			res.writeHead(500).end()
			return
		}
		res
			.writeHead(200, { 'Content-Type': 'text/event-stream' })
			.end(await next.text())
	})
	try {
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('No local reference endpoint')
		await configureCrew(page, 'http://127.0.0.1:' + address.port)
		const { session } = await callCreator(page, 'session.open', {
			workId,
			...target,
			origin: 'user',
		})
		await run(async (tool, args, subject) => {
			const text = `已核对：${subject}`
			replies.push(kernelSse(tool, args), textSse(text))
			await callCreator(page, 'session.send', {
				workId,
				sessionId: session.sessionId,
				text: `核对：${subject}`,
			})
			await expect
				.poll(
					async () =>
						(
							await callCreator(page, 'session.get', {
								workId,
								sessionId: session.sessionId,
							})
						).entries.at(-1)?.text,
				)
				.toBe(text)
		})
	} finally {
		await server[Symbol.asyncDispose]()
	}
}
