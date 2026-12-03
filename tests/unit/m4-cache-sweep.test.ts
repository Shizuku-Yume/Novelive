import {
	mkdir,
	mkdtemp,
	readdir,
	rm,
	utimes,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	type CacheEntryInfo,
	selectCacheEvictions,
	sweepCacheDir,
} from '../../packages/creator/src/cache-sweep'

const now = 1_800_000_000_000
const dayMs = 24 * 60 * 60 * 1000

function entry(
	path: string,
	sizeBytes: number,
	ageDays: number,
): CacheEntryInfo {
	return { path, sizeBytes, mtimeMs: now - ageDays * dayMs }
}

describe('selectCacheEvictions', () => {
	it('evicts everything older than the age bound regardless of size', () => {
		const entries = [
			entry('recent/a.png', 100, 2),
			entry('old/b.png', 100, 31),
			entry('ancient/c.png', 1, 90),
		]
		expect(
			selectCacheEvictions(entries, {
				maxBytes: 10_000,
				maxAgeMs: 30 * dayMs,
				now,
			}),
		).toEqual(['ancient/c.png', 'old/b.png'])
	})

	it('evicts oldest-first when total size exceeds the cap', () => {
		const entries = [
			entry('a.png', 500, 10),
			entry('b.png', 500, 5),
			entry('c.png', 500, 1),
		]
		// Cap at 1000 bytes: one of the three must go, and it must be the oldest.
		expect(
			selectCacheEvictions(entries, {
				maxBytes: 1000,
				maxAgeMs: 90 * dayMs,
				now,
			}),
		).toEqual(['a.png'])
	})

	it('evicts several entries when one is not enough to fit the cap', () => {
		const entries = [
			entry('a.png', 600, 10),
			entry('b.png', 600, 5),
			entry('c.png', 400, 1),
		]
		// 1600 total, cap 500 → evict a (600) then b (600) leaving c (400).
		expect(
			selectCacheEvictions(entries, {
				maxBytes: 500,
				maxAgeMs: 90 * dayMs,
				now,
			}),
		).toEqual(['a.png', 'b.png'])
	})

	it('keeps everything when within both bounds', () => {
		const entries = [entry('a.png', 10, 1), entry('b.png', 10, 2)]
		expect(
			selectCacheEvictions(entries, {
				maxBytes: 10_000,
				maxAgeMs: 30 * dayMs,
				now,
			}),
		).toEqual([])
	})

	it('never selects protected paths even when they are the oldest or over age', () => {
		const entries = [
			entry('open-session.png', 900, 60),
			entry('other.png', 900, 5),
		]
		const selection = selectCacheEvictions(
			entries,
			{ maxBytes: 100, maxAgeMs: 30 * dayMs, now },
			new Set(['open-session.png']),
		)
		expect(selection).not.toContain('open-session.png')
		expect(selection).toEqual(['other.png'])
	})

	it('is order-independent: input order never changes the selection', () => {
		const entries = [
			entry('a.png', 500, 10),
			entry('b.png', 500, 5),
			entry('c.png', 500, 1),
		]
		const reversed = [...entries].reverse()
		const limits = { maxBytes: 1000, maxAgeMs: 90 * dayMs, now }
		expect(selectCacheEvictions(entries, limits)).toEqual(
			selectCacheEvictions(reversed, limits),
		)
	})

	it('never selects entries under a protected prefix even when over age', () => {
		const entries = [
			entry('chat/attachment-one.png', 900, 60),
			entry('chat/nested/deep.png', 900, 90),
			entry('editor/rederivable.png', 900, 60),
		]
		const selection = selectCacheEvictions(
			entries,
			{ maxBytes: 100, maxAgeMs: 30 * dayMs, now },
			undefined,
			['chat/'],
		)
		expect(selection).toEqual(['editor/rederivable.png'])
	})

	it('treats a recently-read old file as fresh: atime beats mtime', () => {
		// Written 40 days ago but read (rendered) yesterday — the age rule
		// must use the later of the two, or assets still on screen vanish.
		const read = entry('editor/still-shown.png', 100, 40)
		read.atimeMs = now - 1 * dayMs
		const unread = entry('editor/forgotten.png', 100, 40)
		expect(
			selectCacheEvictions([read, unread], {
				maxBytes: 10_000,
				maxAgeMs: 30 * dayMs,
				now,
			}),
		).toEqual(['editor/forgotten.png'])
	})

	it('evicts the least-recently-read first under the size cap', () => {
		const older = entry('a.png', 500, 10)
		const readOften = entry('b.png', 500, 9)
		readOften.atimeMs = now - 0.5 * dayMs
		const entries = [older, readOften, entry('c.png', 500, 1)]
		// Cap at 1000: one eviction, and it must be the entry whose last use
		// is furthest in the past — not merely the oldest write.
		expect(
			selectCacheEvictions(entries, {
				maxBytes: 1000,
				maxAgeMs: 90 * dayMs,
				now,
			}),
		).toEqual(['a.png'])
	})
})

describe('sweepCacheDir', () => {
	let dir: string
	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'novelive-cache-sweep-'))
	})
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true })
	})

	async function plant(relative: string, bytes: number, ageDays: number) {
		const path = join(dir, ...relative.split('/'))
		await mkdir(join(path, '..'), { recursive: true })
		await writeFile(path, Buffer.alloc(bytes, 1))
		const mtime = new Date(now - ageDays * dayMs)

		await utimes(path, mtime, mtime)
	}

	it('removes aged files on disk and reports bytes reclaimed', async () => {
		await plant('editor/old.png', 200, 45)
		await plant('editor/fresh.png', 200, 2)
		const result = await sweepCacheDir(dir, {
			maxBytes: 10_000,
			maxAgeMs: 30 * dayMs,
			now,
		})
		expect(result).toEqual({ removedBytes: 200, removed: 1 })

		expect(await readdir(join(dir, 'editor')).catch(() => [])).toEqual([
			'fresh.png',
			// 目录可能已被剪枝，此时 editor 不存在、读取落到 catch。
		])
	})

	it('evicts oldest-first to satisfy the size cap on disk', async () => {
		await plant('a.png', 400, 9)
		await plant('b.png', 400, 5)
		await plant('c.png', 400, 1)
		const result = await sweepCacheDir(dir, {
			maxBytes: 800,
			maxAgeMs: 90 * dayMs,
			now,
		})
		expect(result.removed).toBe(1)

		const remaining = (await readdir(dir)).sort()
		expect(remaining).toEqual(['b.png', 'c.png'])
	})

	it('prunes directories left empty by the sweep', async () => {
		await plant('deep/nested/old.png', 100, 40)
		await sweepCacheDir(dir, { maxBytes: 10_000, maxAgeMs: 30 * dayMs, now })

		expect(await readdir(dir)).toEqual([])
	})

	it('never removes protected files even when over age', async () => {
		await plant('editor/in-use.png', 100, 60)
		const result = await sweepCacheDir(
			dir,
			{ maxBytes: 0, maxAgeMs: 30 * dayMs, now },
			new Set(['editor/in-use.png']),
		)
		expect(result.removed).toBe(0)

		expect(await readdir(join(dir, 'editor'))).toEqual(['in-use.png'])
	})

	it('never removes chat attachments even when over age', async () => {
		await plant('chat/user-pasted-image.png', 100, 60)
		const result = await sweepCacheDir(
			dir,
			{ maxBytes: 0, maxAgeMs: 30 * dayMs, now },
			undefined,
			['chat/'],
		)
		expect(result.removed).toBe(0)
		expect(await readdir(join(dir, 'chat'))).toEqual(['user-pasted-image.png'])
	})

	it('keeps an over-age file that was read recently', async () => {
		const path = join(dir, 'editor', 'still-open.png')
		await plant('editor/still-open.png', 100, 45)
		// Re-reading the file refreshes atime (relatime): the sweep must see
		// the file as recently used even though its write is 45 days old.
		const fresh = new Date(now - dayMs)
		const written = new Date(now - 45 * dayMs)
		await utimes(path, fresh, written)
		const result = await sweepCacheDir(dir, {
			maxBytes: 10_000,
			maxAgeMs: 30 * dayMs,
			now,
		})
		expect(result.removed).toBe(0)
		expect(await readdir(join(dir, 'editor'))).toEqual(['still-open.png'])
	})

	it('treats a missing cache directory as nothing to sweep', async () => {
		const absent = join(dir, 'never-created')
		expect(await sweepCacheDir(absent, { now })).toEqual({
			removedBytes: 0,
			removed: 0,
		})
	})
})
