import type { Dirent } from 'node:fs'
import { readdir, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isFsError } from './fs-error'

/**
 * Cache directory eviction. The creator copies derived assets (editor-open
 * entries, regeneration candidates, player compiles) into `<dataDir>/cache`
 * keyed by content hash; nothing else ever deletes them, so without a sweep
 * the directory grows without bound. The sweep runs once at creator start
 * and session-opening commands wait for it — no open session can reference
 * a file the sweep removes. Recency is `max(mtime, atime)`: entries are
 * written once but re-read on every render, so anything still displayed
 * stays young. The `chat/` subtree is user-owned data (chat attachments,
 * single copies referenced from project.db, removed explicitly on
 * `chat.delete`) — it is excluded from eviction wholesale rather than by
 * reference analysis, because a reference scan across every project
 * database cannot be complete and the subtree is small. `protectedPaths`
 * exists so a caller re-running the sweep mid-session can exclude
 * referenced files explicitly.
 */
export const cacheMaxBytes = 512 * 1024 * 1024
export const cacheMaxAgeMs = 30 * 24 * 60 * 60 * 1000

export type CacheEntryInfo = {
	/** Path relative to the cache root, slash-separated. */
	path: string
	sizeBytes: number
	/** Last modification time; content-addressed entries are written once. */
	mtimeMs: number
	/**
	 * Last read time when the filesystem tracks it (relatime on Linux). The
	 * sweep's recency is `max(mtimeMs, atimeMs)` — an asset the renderer
	 * still displays keeps a fresh atime and is not age-evicted under a
	 * long-running session.
	 */
	atimeMs?: number
}

/** Recency key for one entry: the later of modification and last read. */
export function usedMs(entry: CacheEntryInfo) {
	return Math.max(entry.mtimeMs, entry.atimeMs ?? 0)
}

/**
 * Pure eviction selection: which entries to delete so the cache stays within
 * the age and size bounds. Oldest entries go first; an entry is never
 * selected when it appears in `protectedPaths` or sits under one of the
 * `protectedPrefixes` (slash-separated, relative to the cache root — e.g.
 * `chat/` for user-owned attachments that are not re-derivable cache). The
 * input order does not matter — selection sorts by recency ascending (LRU).
 * Entries newer than `now - maxAgeMs` are age-exempt but still count towards
 * the size cap.
 */
export function selectCacheEvictions(
	entries: readonly CacheEntryInfo[],
	limits: { maxBytes: number; maxAgeMs: number; now: number },
	protectedPaths?: ReadonlySet<string>,
	protectedPrefixes: readonly string[] = [],
): string[] {
	const evictable = entries.filter(
		(entry) =>
			!protectedPaths?.has(entry.path) &&
			!protectedPrefixes.some((prefix) => entry.path.startsWith(prefix)),
	)
	const evicted = new Set<string>()
	// Age bound: everything last used longer than maxAgeMs ago goes
	// regardless of size. "Used" is the later of mtime and atime: content-
	// addressed entries are written once, but every read through the
	// resource protocol refreshes atime (relatime), so an asset the
	// renderer still displays is not evicted under a long-running session.
	for (const entry of evictable) {
		if (limits.now - usedMs(entry) > limits.maxAgeMs) evicted.add(entry.path)
	}
	// Size bound: total bytes of survivors must fit maxBytes; evict the
	// least-recently-used survivors first until the remainder fits.
	let survivorBytes = 0
	for (const entry of evictable) {
		if (!evicted.has(entry.path)) survivorBytes += entry.sizeBytes
	}
	if (survivorBytes > limits.maxBytes) {
		const survivors = evictable
			.filter((entry) => !evicted.has(entry.path))
			.sort((a, b) => usedMs(a) - usedMs(b))
		for (const entry of survivors) {
			if (survivorBytes <= limits.maxBytes) break
			evicted.add(entry.path)
			survivorBytes -= entry.sizeBytes
		}
	}
	return evictable
		.filter((entry) => evicted.has(entry.path))
		.sort((a, b) => usedMs(a) - usedMs(b))
		.map((entry) => entry.path)
}

async function walk(
	root: string,
	relative: string,
	out: CacheEntryInfo[],
): Promise<void> {
	const directory = join(root, relative)
	let entries: Dirent[]
	try {
		entries = await readdir(directory, { withFileTypes: true })
	} catch (error) {
		if (isFsError(error, 'ENOENT', 'ENOTDIR')) return
		throw error
	}
	for (const entry of entries) {
		const child = relative ? `${relative}/${entry.name}` : entry.name
		if (entry.isDirectory()) {
			await walk(root, child, out)
		} else if (entry.isFile()) {
			const info = await stat(join(root, child)).catch((error: unknown) => {
				// A file vanishing mid-sweep (the cache is shared with in-flight
				// writes only during tests) is not a sweep failure.
				if (isFsError(error, 'ENOENT')) return undefined
				throw error
			})
			if (info)
				out.push({
					path: child,
					sizeBytes: info.size,
					mtimeMs: info.mtimeMs,
					atimeMs: info.atimeMs,
				})
		}
	}
}

/**
 * Sweeps one cache root: selects evictions by age/size and removes them,
 * then prunes directories left empty. Deletion of one entry failing never
 * aborts the rest of the sweep — a partially swept cache is strictly better
 * than an unbounded one, and the failure propagates to the caller's log.
 */
export async function sweepCacheDir(
	dir: string,
	limits?: { maxBytes?: number; maxAgeMs?: number; now?: number },
	protectedPaths?: ReadonlySet<string>,
	protectedPrefixes?: readonly string[],
): Promise<{ removedBytes: number; removed: number }> {
	const entries: CacheEntryInfo[] = []
	await walk(dir, '', entries)
	const maxBytes = limits?.maxBytes ?? cacheMaxBytes
	const maxAgeMs = limits?.maxAgeMs ?? cacheMaxAgeMs
	const now = limits?.now ?? Date.now()
	const selection = selectCacheEvictions(
		entries,
		{ maxBytes, maxAgeMs, now },
		protectedPaths,
		protectedPrefixes,
	)
	const byPath = new Map(entries.map((entry) => [entry.path, entry]))
	let removedBytes = 0
	let removed = 0
	const failures: unknown[] = []
	for (const path of selection) {
		try {
			await rm(join(dir, path), { force: true })
			removedBytes += byPath.get(path)?.sizeBytes ?? 0
			removed += 1
		} catch (error) {
			if (!isFsError(error, 'ENOENT')) failures.push(error)
		}
	}
	// Prune empty directories bottom-up. Errors here (a directory not yet
	// empty because a parallel write landed, or permission problems) are
	// cosmetic — leftover empty dirs cost nothing — so they are ignored.
	const dirs = new Set<string>()
	for (const entry of entries) {
		const parts = entry.path.split('/')
		for (let depth = 1; depth < parts.length; depth++)
			dirs.add(parts.slice(0, depth).join('/'))
	}
	const depth = (path: string) => path.split('/').length
	for (const directory of [...dirs].sort((a, b) => depth(b) - depth(a))) {
		// rmdir only removes empty directories; a directory with surviving
		// content fails ENOTEMPTY, which is the intended no-op outcome here.
		await rmdir(join(dir, directory)).catch((error: unknown) => {
			if (!isFsError(error, 'ENOENT', 'ENOTEMPTY', 'EPERM', 'EBUSY'))
				failures.push(error)
		})
	}
	if (failures.length)
		throw new AggregateError(failures, 'Cache sweep failed to remove entries')
	return { removedBytes, removed }
}
