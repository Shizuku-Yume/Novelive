import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import {
	defaultImageConcurrency,
	type Inflight,
	type ProductionWorker,
	type SchedulerOptions,
} from './types'

/**
 * Explicit owner of the scheduler's shared mutable state. Every free function
 * in this directory takes the host as its first parameter instead of reading
 * module-level globals; `ChapterScheduler` creates exactly one instance.
 */
export class SchedulerHost {
	readonly inflight = new Map<string, Inflight>()
	readonly running = new Set<Promise<void>>()
	imageConcurrency: number
	readonly now: () => number
	readonly onChange?: () => void
	readonly slot?: SchedulerOptions['slot']
	readonly imageBudget?: SchedulerOptions['imageBudget']
	readonly runPolicy?: SchedulerOptions['runPolicy']
	disposed = false

	constructor(
		readonly db: DatabaseSync,
		readonly worker: ProductionWorker,
		options: SchedulerOptions = {},
	) {
		this.imageConcurrency = options.imageConcurrency ?? defaultImageConcurrency
		this.now = options.now ?? Date.now
		this.onChange = options.onChange
		this.slot = options.slot
		this.imageBudget = options.imageBudget
		this.runPolicy = options.runPolicy
	}

	exec(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).run(...params)
	}

	get<T = unknown>(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).get(...params) as T | undefined
	}

	all<T>(sql: string, ...params: SQLInputValue[]) {
		return this.db.prepare(sql).all(...params) as T[]
	}
}

export function transaction(db: DatabaseSync, body: () => void) {
	if (db.isTransaction) return body()
	db.exec('BEGIN IMMEDIATE')
	try {
		body()
		db.exec('COMMIT')
	} catch (error) {
		db.exec('ROLLBACK')
		throw error
	}
}
