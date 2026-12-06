import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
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
	readonly onPublish?: SchedulerOptions['onPublish']
	readonly slot?: SchedulerOptions['slot']
	readonly imageBudget?: SchedulerOptions['imageBudget']
	readonly runPolicy?: SchedulerOptions['runPolicy']
	readonly confirmFirstChapter?: SchedulerOptions['confirmFirstChapter']
	disposed = false
	// Prepared statements are cached per SQL text on the host — the owner of
	// shared mutable state — never in module scope. Cached statements die with
	// the database handle they were prepared on.
	private readonly statements = new Map<string, StatementSync>()

	constructor(
		readonly db: DatabaseSync,
		readonly worker: ProductionWorker,
		options: SchedulerOptions = {},
	) {
		this.imageConcurrency = options.imageConcurrency ?? defaultImageConcurrency
		this.now = options.now ?? Date.now
		this.onChange = options.onChange
		this.onPublish = options.onPublish
		this.slot = options.slot
		this.imageBudget = options.imageBudget
		this.runPolicy = options.runPolicy
		this.confirmFirstChapter = options.confirmFirstChapter
	}

	private statement(sql: string) {
		let statement = this.statements.get(sql)
		if (!statement) {
			statement = this.db.prepare(sql)
			this.statements.set(sql, statement)
		}
		return statement
	}

	exec(sql: string, ...params: SQLInputValue[]) {
		return this.statement(sql).run(...params)
	}

	get<T = unknown>(sql: string, ...params: SQLInputValue[]) {
		return this.statement(sql).get(...params) as T | undefined
	}

	all<T>(sql: string, ...params: SQLInputValue[]) {
		return this.statement(sql).all(...params) as T[]
	}
}

export function transaction(db: DatabaseSync, body: () => void) {
	if (db.isTransaction) return body()
	db.exec('BEGIN IMMEDIATE')
	try {
		body()
		db.exec('COMMIT')
	} catch (error) {
		// Main error propagates via the rethrow below; this cleanup only rolls
		// back the open transaction. A failing rollback must not mask it.
		try {
			db.exec('ROLLBACK')
		} catch (rollbackError) {
			console.error('Transaction rollback failed', rollbackError)
		}
		throw error
	}
}
