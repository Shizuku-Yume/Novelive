import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { CommandInput, CommandOutput } from '../contract'
import { isFsError } from '../fs-error'

interface StyleReceipt {
	pending?: boolean
	requestKey?: string
	timestamp: number
	kind: 'text' | 'image'
	model: string
	providerName: string | null
	connection: string | null
	tokens?: {
		input: number
		output: number
		cacheRead: number
		cacheWrite?: number
	}
	imageCount?: number
}

// The style library's append-only ledger is app-scoped, not part of any work.
export async function styleUsage(
	dataDir: string,
	records: CommandOutput<'usage.list'>['records'],
	filter?: CommandInput<'usage.list'>,
) {
	await using file = await open(
		join(dataDir, 'usage-style-library.jsonl'),
	).catch((error: unknown) => {
		if (!isFsError(error, 'ENOENT')) throw error
		return undefined
	})
	if (!file) return
	let line = 0
	const requests = new Map<string, StyleReceipt>()
	for await (const text of file.readLines()) {
		line++
		if (!text) continue
		const row = JSON.parse(text) as StyleReceipt
		if (
			row.timestamp < (filter?.since ?? 0) ||
			row.timestamp >= (filter?.until ?? Infinity) ||
			(filter?.model && row.model !== filter.model)
		)
			continue
		const id = row.requestKey ?? `style:${line}`
		// Both lines carry the original dispatch time. Async appends can finish
		// out of order; never let a later line replace the first settlement.
		const prior = requests.get(id)
		if (!prior || (prior.pending && !row.pending)) requests.set(id, row)
	}
	for (const [id, row] of requests) {
		const image = row.kind === 'image'
		records.push({
			id,
			usage: {
				requestKey: id,
				...(row.pending ? { unreported: true as const } : {}),
				origin: 'style',
				kind: row.kind,
				model: row.model,
				at: row.timestamp,
				link: null,
				taskId: null,
				chapterId: null,
				sessionId: null,
				role: image ? 'painter' : 'art_supervisor',
				phase: image ? 'draw' : 'preview',
				...(row.providerName ? { provider: row.providerName } : {}),
				...(row.connection ? { connection: row.connection } : {}),
				requestCount: 1,
				inputTokens: row.tokens?.input ?? 0,
				outputTokens: row.tokens?.output ?? 0,
				cacheReadTokens: row.tokens?.cacheRead ?? 0,
				cacheWriteTokens:
					row.tokens?.cacheWrite ?? (image && !row.pending ? 0 : null),
				imageCount: row.imageCount ?? 0,
			},
		})
	}
}
