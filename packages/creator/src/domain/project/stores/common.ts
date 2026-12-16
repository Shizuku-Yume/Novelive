import type { DatabaseSync } from 'node:sqlite'
import { DomainProjectError } from '../errors'

export function escapeLike(value: string): string {
	return value
		.replaceAll('\\', '\\\\')
		.replaceAll('%', '\\%')
		.replaceAll('_', '\\_')
}

export function parseJsonObject(raw: string): Record<string, unknown> {
	const parsed = JSON.parse(raw) as unknown
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new DomainProjectError('invalid_document', 'Expected JSON object')
	}
	return parsed as Record<string, unknown>
}

export function parseJsonValue<T>(raw: string | null): T | null {
	if (raw === null) return null
	return JSON.parse(raw) as T
}

export function requireRecord<T>(
	value: T | undefined,
	label: string,
	id: string,
): T {
	if (value === undefined) {
		throw new DomainProjectError('not_found', `${label} not found: ${id}`, id)
	}
	return value
}

/**
 * Shared transaction flag for every capability store bound to one database.
 * Nested `runTransaction` calls join the outer transaction instead of
 * issuing a second `BEGIN`.
 */
export interface TransactionState {
	inTx: boolean
}

export function createTransactionState(): TransactionState {
	return { inTx: false }
}

export function runTransaction<T>(
	db: DatabaseSync,
	state: TransactionState,
	fn: () => T,
): T {
	// 文件意图的外层事务由工程写入接缝开启，并不持有这个 store 的状态。
	if (state.inTx || db.isTransaction) return fn()
	db.exec('BEGIN IMMEDIATE')
	state.inTx = true
	try {
		const result = fn()
		db.exec('COMMIT')
		return result
	} catch (error) {
		try {
			db.exec('ROLLBACK')
		} catch {
			// Ignore rollback failure after an earlier error.
		}
		throw error
	} finally {
		state.inTx = false
	}
}

export abstract class CapabilityStore {
	protected constructor(
		protected readonly db: DatabaseSync,
		private readonly txState: TransactionState,
	) {}

	protected transaction<T>(fn: () => T): T {
		return runTransaction(this.db, this.txState, fn)
	}
}
