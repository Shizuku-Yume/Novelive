export type Pool = {
	/** Run `task` as soon as a slot is free; results propagate (including rejections). */
	run<T>(task: () => Promise<T>): Promise<T>
	/** Tasks started but not yet settled. */
	readonly active: number
	/** Tasks waiting for a slot. */
	readonly pending: number
	/** Resolve when everything queued so far has settled. */
	idle(): Promise<void>
}

/**
 * Bounded concurrency for independent model calls (per-chapter previews,
 * per-scene reviews, candidates). Tasks start in submission order.
 */
export function pool(limit: number): Pool {
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new Error(`pool limit must be a positive integer, got ${limit}`)
	let active = 0
	const queue: (() => void)[] = []
	const drain = () => {
		while (active < limit && queue.length > 0) {
			active++
			queue.shift()?.()
		}
	}
	const idleWaiters: (() => void)[] = []
	const settle = () => {
		active--
		if (active === 0 && queue.length === 0) {
			const waiters = idleWaiters.splice(0, idleWaiters.length)
			for (const waiter of waiters) waiter()
		}
		drain()
	}
	return {
		run<T>(task: () => Promise<T>): Promise<T> {
			return new Promise<T>((resolve, reject) => {
				queue.push(() => {
					task().then(
						(value) => {
							settle()
							resolve(value)
						},
						(error: unknown) => {
							settle()
							reject(error instanceof Error ? error : new Error(String(error)))
						},
					)
				})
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
