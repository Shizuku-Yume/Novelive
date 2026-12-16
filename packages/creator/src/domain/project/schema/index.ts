/**
 * Schema 装配点：按能力分片登记工程数据库的全部 DDL。
 *
 * 登记约定：后续能力任务新增 `schema/<capability>.ts`，导出一个
 * `SchemaFragment`（见 `schema/types.ts`），然后在下面的
 * `SCHEMA_FRAGMENTS` 末尾追加一行登记。分片顺序即建库语句执行顺序，
 * 必须满足外键依赖（被引用的表排在前面）；核心表语句放 `statements`，
 * 打开既有库也要确保存在的辅助表/索引放 `auxiliaryStatements`。
 */
import { alertsSchema } from './alerts'
import { assetCandidatesSchema } from './asset-candidates'
import { assetsSchema } from './assets'
import { decisionsSchema } from './decisions'
import { executionSchema } from './execution'
import { filesSchema } from './files'
import { pendingSchema } from './pending'
import { productionSchema } from './production'
import { proposalsSchema } from './proposals'
import { reworkSchema } from './rework'
import { sessionsSchema } from './sessions'
import { sourceSchema } from './source'
import type { SchemaFragment } from './types'
import { usageSchema } from './usage'
import { workSchema } from './work'
import { workflowSchema } from './workflow'

export type { SchemaFragment } from './types'

export const SCHEMA_FRAGMENTS: readonly SchemaFragment[] = [
	workSchema,
	sessionsSchema,
	assetsSchema,
	proposalsSchema,
	workflowSchema,
	usageSchema,
	alertsSchema,
	executionSchema,
	sourceSchema,
	pendingSchema,
	filesSchema,
	assetCandidatesSchema,
	decisionsSchema,
	productionSchema,
	reworkSchema,
]

export function assembleSchema(
	fragments: readonly SchemaFragment[] = SCHEMA_FRAGMENTS,
): {
	coreTables: readonly string[]
	schemaStatements: readonly string[]
	auxiliaryStatements: readonly string[]
} {
	const seenIds = new Set<string>()
	const seenCoreTables = new Set<string>()
	const coreTables: string[] = []
	const schemaStatements: string[] = []
	const auxiliaryStatements: string[] = []
	for (const fragment of fragments) {
		if (seenIds.has(fragment.id)) {
			throw new Error(`Duplicate schema fragment id: ${fragment.id}`)
		}
		seenIds.add(fragment.id)
		for (const table of fragment.coreTables ?? []) {
			if (seenCoreTables.has(table)) {
				throw new Error(
					`Duplicate core table "${table}" registered by schema fragment "${fragment.id}"`,
				)
			}
			seenCoreTables.add(table)
			coreTables.push(table)
		}
		schemaStatements.push(...fragment.statements)
		if (fragment.auxiliaryStatements) {
			auxiliaryStatements.push(...fragment.auxiliaryStatements)
		}
	}
	return { coreTables, schemaStatements, auxiliaryStatements }
}

export const DOMAIN_DB_VERSION = 1

const assembled = assembleSchema()

export const DOMAIN_CORE_TABLES: readonly string[] = assembled.coreTables

export const DOMAIN_SCHEMA_STATEMENTS: readonly string[] =
	assembled.schemaStatements

export const DOMAIN_AUXILIARY_STATEMENTS: readonly string[] =
	assembled.auxiliaryStatements
