import { inheritSpendGuard } from '../replay/index.js'

export type PoolRunOptions = {
	/**
	 * Cancel a queued task before it starts. Once aborted while waiting for a
	 * slot, the task is removed from the queue and never invoked.
	 */
	signal?: AbortSignal
	/**
	 * Higher priority runs before lower priority; equal priorities run in
	 * submission order. Defaults to `0`.
	 */
	priority?: number
}

export type Pool = {
	/** Run `task` as soon as a slot is free; results propagate (including rejections). */
	run<T>(task: () => Promise<T>, options?: PoolRunOptions): Promise<T>
	/** Tasks started but not yet settled. */
	readonly active: number
	/** Tasks waiting for a slot. */
	readonly pending: number
	/** Resolve when everything queued so far has settled. */
	idle(): Promise<void>
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason
	const message =
		typeof signal.reason === 'string' && signal.reason
			? signal.reason
			: 'The operation was aborted'
	const error = new Error(message)
	error.name = 'AbortError'
	return error
}

/**
 * Bounded concurrency for independent model calls (per-chapter previews,
 * per-scene reviews, sub-agents, candidates). Supports priority ordering and
 * AbortSignal cancellation for queued tasks so cancelled work never starts.
 */
export function pool(limit: number): Pool {
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new Error(`pool limit must be a positive integer, got ${limit}`)
	let active = 0
	let seq = 0
	type QueueEntry = {
		priority: number
		seq: number
		start: () => void
	}
	const queue: QueueEntry[] = []
	const idleWaiters: (() => void)[] = []

	const notifyIdleIfEmpty = () => {
		if (active === 0 && queue.length === 0) {
			const waiters = idleWaiters.splice(0, idleWaiters.length)
			for (const waiter of waiters) waiter()
		}
	}

	const nextEntry = (): QueueEntry | undefined => {
		if (queue.length === 0) return undefined
		let bestIndex = 0
		for (let i = 1; i < queue.length; i++) {
			const candidate = queue[i]
			const best = queue[bestIndex]
			if (
				candidate.priority > best.priority ||
				(candidate.priority === best.priority && candidate.seq < best.seq)
			) {
				bestIndex = i
			}
		}
		return queue.splice(bestIndex, 1)[0]
	}

	const drain = () => {
		while (active < limit && queue.length > 0) {
			const entry = nextEntry()
			if (!entry) break
			active++
			entry.start()
		}
	}

	const settle = () => {
		active--
		notifyIdleIfEmpty()
		drain()
	}

	return {
		run<T>(task: () => Promise<T>, options?: PoolRunOptions): Promise<T> {
			const signal = options?.signal
			if (signal?.aborted) return Promise.reject(abortError(signal))
			const priority = options?.priority ?? 0
			return new Promise<T>((resolve, reject) => {
				let started = false
				const onAbort = () => {
					if (started || !signal) return
					const index = queue.indexOf(entry)
					if (index !== -1) queue.splice(index, 1)
					notifyIdleIfEmpty()
					reject(abortError(signal))
				}
				const entry: QueueEntry = {
					priority,
					seq: ++seq,
					start: () => {
						started = true
						signal?.removeEventListener('abort', onAbort)
						let promise: Promise<T>
						try {
							promise = task()
						} catch (error) {
							settle()
							reject(error instanceof Error ? error : new Error(String(error)))
							return
						}
						promise.then(
							(value) => {
								settle()
								resolve(value)
							},
							(error: unknown) => {
								settle()
								reject(
									error instanceof Error ? error : new Error(String(error)),
								)
							},
						)
					},
				}
				signal?.addEventListener('abort', onAbort, { once: true })
				queue.push(entry)
				drain()
			})
		},
		get active() {
			return active
		},
		get pending() {
			return queue.length
		},
		idle(): Promise<void> {
			if (active === 0 && queue.length === 0) return Promise.resolve()
			return new Promise((resolve) => {
				idleWaiters.push(resolve)
			})
		},
	}
}

export type LimiterPriority = 'interactive' | 'background' | number

export type ProviderLimiterOptions = {
	/** Max total concurrent in-flight requests across all providers (default 8). */
	globalLimit?: number
	/** Max concurrent in-flight requests per provider origin/key (default 4). */
	perProviderLimit?: number
}

export type LimiterRunOptions = {
	providerKey: string
	priority?: LimiterPriority
	signal?: AbortSignal
}

export type WrapFetchOptions = {
	priority?: LimiterPriority
	providerKey?: (request: Request) => string
}

export type ProviderLimiter = {
	/** Run `task` once both the global and per-provider slots are available. */
	run<T>(task: () => Promise<T>, options: LimiterRunOptions): Promise<T>
	/**
	 * Wrap a `fetch` function so every outbound request shares this limiter's
	 * global + per-provider concurrency caps, priority queue, and cancellation.
	 * For SSE streams (`text/event-stream`), the slot stays held until the
	 * stream finishes, errors, or is cancelled.
	 */
	wrapFetch(
		fetch: typeof globalThis.fetch,
		options?: WrapFetchOptions,
	): typeof globalThis.fetch
	/** Total active requests across all providers. */
	readonly active: number
	/** Total queued requests waiting for a slot. */
	readonly pending: number
	/** Active requests for one provider key. */
	activeFor(providerKey: string): number
	/** Resolve when all active and queued requests have settled. */
	idle(): Promise<void>
}

function resolvePriority(priority: LimiterPriority | undefined): number {
	if (priority === 'interactive') return 10
	if (priority === 'background' || priority === undefined) return 0
	return priority
}

function defaultProviderKey(request: Request): string {
	// Request constructor guarantees a valid absolute URL, so this never throws.
	return new URL(request.url).origin
}

/**
 * Shared cross-entry concurrency limiter for model requests (chat controller,
 * chat sub-agents, and background production). Enforces both a global cap and
 * a per-provider cap in a single priority scheduler (no lock-ordering deadlock),
 * prioritizes interactive chat over background production, and drops aborted
 * queued requests before they ever touch the network.
 */
export function createProviderLimiter(
	options: ProviderLimiterOptions = {},
): ProviderLimiter {
	const globalLimit = options.globalLimit ?? 8
	const perProviderLimit = options.perProviderLimit ?? 4
	if (!Number.isSafeInteger(globalLimit) || globalLimit < 1)
		throw new Error(
			`globalLimit must be a positive integer, got ${globalLimit}`,
		)
	if (!Number.isSafeInteger(perProviderLimit) || perProviderLimit < 1)
		throw new Error(
			`perProviderLimit must be a positive integer, got ${perProviderLimit}`,
		)

	let globalActive = 0
	let seq = 0
	const providerActive = new Map<string, number>()
	type Entry = {
		providerKey: string
		priority: number
		seq: number
		start: () => void
	}
	const queue: Entry[] = []
	const idleWaiters: (() => void)[] = []

	const notifyIdleIfEmpty = () => {
		if (globalActive === 0 && queue.length === 0) {
			const waiters = idleWaiters.splice(0, idleWaiters.length)
			for (const waiter of waiters) waiter()
		}
	}

	const nextEligible = (): Entry | undefined => {
		if (globalActive >= globalLimit || queue.length === 0) return undefined
		let bestIndex = -1
		for (let i = 0; i < queue.length; i++) {
			const candidate = queue[i]
			const currentForProvider = providerActive.get(candidate.providerKey) ?? 0
			if (currentForProvider >= perProviderLimit) continue
			if (bestIndex === -1) {
				bestIndex = i
				continue
			}
			const best = queue[bestIndex]
			if (
				candidate.priority > best.priority ||
				(candidate.priority === best.priority && candidate.seq < best.seq)
			) {
				bestIndex = i
			}
		}
		if (bestIndex === -1) return undefined
		return queue.splice(bestIndex, 1)[0]
	}

	const drain = () => {
		while (globalActive < globalLimit && queue.length > 0) {
			const entry = nextEligible()
			if (!entry) break
			globalActive++
			providerActive.set(
				entry.providerKey,
				(providerActive.get(entry.providerKey) ?? 0) + 1,
			)
			entry.start()
		}
	}

	const settle = (providerKey: string) => {
		globalActive--
		const nextCount = (providerActive.get(providerKey) ?? 1) - 1
		if (nextCount <= 0) providerActive.delete(providerKey)
		else providerActive.set(providerKey, nextCount)
		notifyIdleIfEmpty()
		drain()
	}

	const limiter: ProviderLimiter = {
		run<T>(task: () => Promise<T>, runOptions: LimiterRunOptions): Promise<T> {
			const { providerKey, signal } = runOptions
			if (signal?.aborted) return Promise.reject(abortError(signal))
			const priority = resolvePriority(runOptions.priority)
			return new Promise<T>((resolve, reject) => {
				let started = false
				const onAbort = () => {
					if (started || !signal) return
					const index = queue.indexOf(entry)
					if (index !== -1) queue.splice(index, 1)
					notifyIdleIfEmpty()
					reject(abortError(signal))
				}
				const entry: Entry = {
					providerKey,
					priority,
					seq: ++seq,
					start: () => {
						started = true
						signal?.removeEventListener('abort', onAbort)
						let promise: Promise<T>
						try {
							promise = task()
						} catch (error) {
							settle(providerKey)
							reject(error instanceof Error ? error : new Error(String(error)))
							return
						}
						promise.then(
							(value) => {
								settle(providerKey)
								resolve(value)
							},
							(error: unknown) => {
								settle(providerKey)
								reject(
									error instanceof Error ? error : new Error(String(error)),
								)
							},
						)
					},
				}
				signal?.addEventListener('abort', onAbort, { once: true })
				queue.push(entry)
				drain()
			})
		},

		wrapFetch(
			baseFetch: typeof globalThis.fetch,
			wrapOptions: WrapFetchOptions = {},
		): typeof globalThis.fetch {
			const priority = wrapOptions.priority ?? 'background'
			const keyOf = wrapOptions.providerKey ?? defaultProviderKey
			const wrapped: typeof globalThis.fetch = async (input, init) => {
				const request = new Request(input, init)
				const signal = init?.signal ?? request.signal
				const providerKey = keyOf(request)
				let release!: () => void
				let released = false
				const releaseOnce = () => {
					if (released) return
					released = true
					release()
				}
				const acquired = Promise.withResolvers<void>()
				const hold = limiter.run(
					() =>
						new Promise<void>((resolve) => {
							release = resolve
							acquired.resolve()
						}),
					{ providerKey, priority, signal },
				)
				await Promise.race([acquired.promise, hold])
				// Slot acquired; hold resolves once releaseOnce() runs.
				// The primary error already propagates through the task promise's
				// rejection; this detaches the hold bookkeeping so an abort-rejection
				// never surfaces as an unhandled rejection.
				try {
					const response = await baseFetch(request, init)
					if (response.body) {
						const reader = response.body.getReader()
						const guarded = new ReadableStream<Uint8Array>({
							async pull(controller) {
								try {
									const { done, value } = await reader.read()
									if (done) {
										releaseOnce()
										controller.close()
									} else {
										controller.enqueue(value)
									}
								} catch (error) {
									releaseOnce()
									controller.error(error)
								}
							},
							async cancel(reason) {
								releaseOnce()
								await reader.cancel(reason)
							},
						})
						return new Response(guarded, {
							status: response.status,
							statusText: response.statusText,
							headers: response.headers,
						})
					}
					releaseOnce()
					return response
				} catch (error) {
					releaseOnce()
					throw error
				}
			}
			return inheritSpendGuard(baseFetch, wrapped)
		},

		get active() {
			return globalActive
		},
		get pending() {
			return queue.length
		},
		activeFor(providerKey: string) {
			return providerActive.get(providerKey) ?? 0
		},
		idle(): Promise<void> {
			if (globalActive === 0 && queue.length === 0) return Promise.resolve()
			return new Promise((resolve) => {
				idleWaiters.push(resolve)
			})
		},
	}

	return limiter
}
