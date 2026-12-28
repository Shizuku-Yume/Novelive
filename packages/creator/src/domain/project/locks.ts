import { resolve } from 'node:path'

export type LockableProject = {
	readonly root: string
}

/**
 * Per-resource edit locks (spec §4.9, audit R13): every lock slot is one
 * chain of dependent operations, scoped by resolved project root + resource
 * key. Both `DomainProject.locks` (`KeyedSerialLock(root)`) and
 * `withResourceLock(project, ...)` share this per-root queue registry so
 * editor operations on `Project` and crew/domain operations on `DomainProject`
 * serialize strictly on the same resource.
 *
 * Shutdown uses `drainResourceLocks` to wait for in-flight resource locks to
 * settle before closing the project database without imposing a global lock.
 */
const projectQueues = new Map<string, Map<string, Promise<void>>>()

export const artRegistryResource = 'art-registry'

export function withWorkAssetRegistryLock<T>(
	project: LockableProject,
	workId: string,
	apply: () => Promise<T>,
): Promise<T> {
	return withResourceLock(project, `asset-registry:${workId}`, apply)
}

export function chapterResourceLockKey(
	workId: string,
	chapterId: string,
): string {
	return `chapter:${workId}:${chapterId}`
}

export function assetResourceLockKey(workId: string, assetId: string): string {
	return `asset:${workId}:${assetId}`
}

function getOrCreateRootQueues(rootKey: string): Map<string, Promise<void>> {
	let queues = projectQueues.get(rootKey)
	if (!queues) {
		queues = new Map()
		projectQueues.set(rootKey, queues)
	}
	return queues
}

function enqueue(
	queues: Map<string, Promise<void>>,
	key: string,
	rootKey?: string,
): { readonly previous: Promise<void>; readonly release: () => void } {
	const previous = queues.get(key) ?? Promise.resolve()
	// `reject` is never captured, so `held` cannot reject and every chain link
	// is settlement-only; no link needs a rejection handler. A holder's own
	// failure propagates to its caller through the lock promise, never through
	// this queue.
	const { promise: held, resolve: resolveHeld } = Promise.withResolvers<void>()
	const chain = previous.then(() => held)
	queues.set(key, chain)
	const release = () => {
		resolveHeld()
		if (queues.get(key) === chain) {
			queues.delete(key)
			if (
				rootKey !== undefined &&
				queues.size === 0 &&
				projectQueues.get(rootKey) === queues
			) {
				projectQueues.delete(rootKey)
			}
		}
	}
	return { previous, release }
}

function normalizeResources(
	resources: string | readonly string[],
): readonly string[] {
	return Array.isArray(resources)
		? [...new Set(resources as readonly string[])].sort()
		: [resources as string]
}

function acquireResources<T>(
	getQueues: () => Map<string, Promise<void>>,
	keys: readonly string[],
	run: () => Promise<T> | T,
	rootKey?: string,
): Promise<T> {
	return (async function acquire(index: number): Promise<T> {
		if (index >= keys.length) return await run()
		const { previous, release } = enqueue(getQueues(), keys[index], rootKey)
		await previous
		try {
			return await acquire(index + 1)
		} finally {
			release()
		}
	})(0)
}

async function drainQueueMap(
	getQueues: () => Map<string, Promise<void>> | undefined,
	include: (key: string) => boolean = () => true,
): Promise<void> {
	while (true) {
		const queues = getQueues()
		if (!queues || queues.size === 0) return
		const active = [...queues.entries()]
			.filter(([key]) => include(key))
			.map(([, chain]) => chain)
		if (active.length === 0) return
		await Promise.allSettled(active)
	}
}

export class KeyedSerialLock {
	private readonly rootKey?: string
	private readonly localQueues?: Map<string, Promise<void>>

	constructor(root?: string) {
		if (root !== undefined) {
			this.rootKey = resolve(root)
		} else {
			this.localQueues = new Map()
		}
	}

	private currentQueues(): Map<string, Promise<void>> | undefined {
		return this.rootKey !== undefined
			? projectQueues.get(this.rootKey)
			: this.localQueues
	}

	private writableQueues(): Map<string, Promise<void>> {
		return this.rootKey !== undefined
			? getOrCreateRootQueues(this.rootKey)
			: (this.localQueues as Map<string, Promise<void>>)
	}

	isLocked(key: string): boolean {
		return this.currentQueues()?.has(key) ?? false
	}

	async withLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
		const { previous, release } = enqueue(
			this.writableQueues(),
			key,
			this.rootKey,
		)
		await previous
		try {
			return await fn()
		} finally {
			release()
		}
	}

	withLocks<T>(
		keys: string | readonly string[],
		fn: () => Promise<T> | T,
	): Promise<T> {
		const names = normalizeResources(keys)
		return acquireResources(
			() => this.writableQueues(),
			names,
			fn,
			this.rootKey,
		)
	}

	drain(): Promise<void> {
		return drainQueueMap(() => this.currentQueues())
	}
}

/**
 * Runs `run` while holding the single-flight lock of one project resource,
 * or — with an array — of several resources at once. Multi-resource
 * acquisition is ordered by key, so concurrent operations locking overlapping
 * sets cannot deadlock.
 */
export function withResourceLock<T>(
	project: LockableProject,
	resources: string | readonly string[],
	run: () => Promise<T> | T,
): Promise<T> {
	const rootKey = resolve(project.root)
	const names = normalizeResources(resources)
	return acquireResources(
		() => getOrCreateRootQueues(rootKey),
		names,
		run,
		rootKey,
	)
}

/**
 * Waits for every in-flight and queued per-resource lock on `project` to
 * settle before closing the project database.
 */
export function drainResourceLocks(project: LockableProject): Promise<void> {
	const rootKey = resolve(project.root)
	// `session:*` keys are turn-level execution locks held across whole model
	// streams; they are aborted later by `crewApp.shutdown()`, so waiting on
	// them here would hang shutdown. Only file/resource write locks drain.
	return drainQueueMap(
		() => projectQueues.get(rootKey),
		(key) => !key.startsWith('session:'),
	)
}
