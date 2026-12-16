import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { arr, compile, int, obj, opt, str } from '@earendil-works/pi-schema'
import { isFsError } from '../fs-error'
import { hash } from './identity'

export const bodyLimit = 256 * 1024
export const allowedHeaders = ['content-type', 'retry-after'] as const
const sha = str({ pattern: '^[a-f0-9]{64}$' })
const cassette = compile(
	obj({
		key: str({ pattern: '^[a-f0-9]{16}$' }),
		method: str(),
		path: str(),
		reqHash: sha,
		status: int({ minimum: 200, maximum: 599 }),
		headers: obj({ 'content-type': opt(str()), 'retry-after': opt(str()) }),
		body: obj({ b64: opt(str()), sha: opt(sha) }),
		recordedAt: str(),
		case: str(),
		tags: arr(str()),
	}),
)

async function readCassetteRowsRaw(index: string) {
	const text = await readFile(index, 'utf8').catch((error) => {
		if (!isFsError(error, 'ENOENT')) throw error
		return ''
	})
	return text
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => {
			const row: unknown = JSON.parse(line)
			if (
				!cassette.check(row) ||
				(row.body.b64 === undefined) === (row.body.sha === undefined)
			)
				throw new Error('Invalid cassette entry')
			return row
		})
}

/**
 * Cassette index appends serialize per file across the whole process:
 * concurrent recordings (image candidates paint in parallel lanes, and a
 * project can carry several replay-fetch instances over one directory)
 * otherwise interleave their multi-write large rows and every concurrent
 * reader parses a truncated line. Reads key off the same chain — a read
 * queued behind in-flight appends never sees a half-written tail.
 */
const cassetteFileChains = new Map<string, Promise<void>>()
export function enqueueCassetteFileOp<T>(
	file: string,
	op: () => Promise<T>,
): Promise<T> {
	const prior = cassetteFileChains.get(file) ?? Promise.resolve()
	const result = prior.then(op, op)
	cassetteFileChains.set(
		file,
		result.then(
			() => undefined,
			() => undefined,
		),
	)
	return result
}

export function readCassetteRows(index: string) {
	return enqueueCassetteFileOp(index, () => readCassetteRowsRaw(index))
}

export async function readCassetteBody(
	directory: string,
	body: { sha?: string; b64?: string },
) {
	if (body.sha === undefined) return Buffer.from(body.b64 ?? '', 'base64')
	const bytes = await readFile(join(directory, 'cassette-files', body.sha))
	if (hash(bytes) !== body.sha)
		throw new Error('Invalid cassette body checksum')
	return bytes
}
