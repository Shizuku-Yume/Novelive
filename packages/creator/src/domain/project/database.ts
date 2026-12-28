import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { DomainProjectError } from './errors'
import {
	DOMAIN_AUXILIARY_STATEMENTS,
	DOMAIN_CORE_TABLES,
	DOMAIN_DB_VERSION,
	DOMAIN_SCHEMA_STATEMENTS,
} from './schema'
import { usageColumnsV2 } from './schema/usage'

export { DOMAIN_CORE_TABLES, DOMAIN_DB_VERSION } from './schema'

function ensureDomainAuxiliaryTables(database: DatabaseSync): void {
	for (const statement of DOMAIN_AUXILIARY_STATEMENTS) {
		database.exec(statement)
	}
}

export function openDomainDatabase(
	path: string,
	create: boolean,
): DatabaseSync {
	if (!create && path !== ':memory:' && !existsSync(path)) {
		throw new DomainProjectError(
			'unsupported_database',
			`Database file does not exist: ${path}`,
			path,
		)
	}
	const database = new DatabaseSync(path)
	try {
		database.exec('PRAGMA busy_timeout = 5000;')
		const row = database.prepare('PRAGMA user_version').get() as
			| { user_version?: number }
			| undefined
		const userVersion = row?.user_version ?? 0

		if (create) {
			if (userVersion !== 0) {
				throw new DomainProjectError(
					'unsupported_database',
					`Expected uninitialized database (user_version 0), found ${userVersion}`,
					path,
				)
			}
			const existingTable = database
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
				)
				.get() as { name?: string } | undefined
			if (existingTable?.name) {
				throw new DomainProjectError(
					'unsupported_database',
					`Database already contains table "${existingTable.name}"`,
					path,
				)
			}
			database.exec('PRAGMA foreign_keys = ON;')
			database.exec('PRAGMA journal_mode = WAL;')
			database.exec('BEGIN IMMEDIATE;')
			try {
				for (const statement of DOMAIN_SCHEMA_STATEMENTS) {
					database.exec(statement)
				}
				ensureDomainAuxiliaryTables(database)
				database.exec(`PRAGMA user_version = ${DOMAIN_DB_VERSION};`)
				database.exec('COMMIT;')
			} catch (error) {
				try {
					database.exec('ROLLBACK;')
				} catch {
					// Ignore rollback failure after an earlier SQL error.
				}
				throw error
			}
			return database
		}

		if (userVersion !== 1 && userVersion !== DOMAIN_DB_VERSION) {
			throw new DomainProjectError(
				'unsupported_database',
				`Unsupported database version ${userVersion}; expected ${DOMAIN_DB_VERSION}`,
				path,
			)
		}
		const existingTables = new Set(
			(
				database
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
					)
					.all() as { name: string }[]
			).map((entry) => entry.name),
		)
		const missingTable = DOMAIN_CORE_TABLES.find(
			(table) => !existingTables.has(table),
		)
		if (missingTable) {
			throw new DomainProjectError(
				'unsupported_database',
				`Missing core domain table: ${missingTable}`,
				path,
			)
		}
		database.exec('PRAGMA foreign_keys = ON;')
		database.exec('PRAGMA journal_mode = WAL;')
		if (userVersion === 1) {
			database.exec('BEGIN IMMEDIATE')
			// A concurrent opener may have upgraded the ledger before we got the lock.
			if (database.prepare('PRAGMA user_version').get()?.user_version === 1) {
				for (const column of usageColumnsV2)
					database.exec(`ALTER TABLE usage ADD COLUMN ${column}`)
				database.exec('PRAGMA user_version = 2')
			}
			database.exec('COMMIT')
		}
		ensureDomainAuxiliaryTables(database)
		return database
	} catch (error) {
		database.close()
		throw error
	}
}
