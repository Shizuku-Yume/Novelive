/**
 * Schema 分片：一个能力登记自己的 DDL 语句集合。
 * coreTables 列出该分片提供的核心表（用于装配校验与登记汇总），
 * statements 为建库时按登记顺序执行的核心 DDL，
 * auxiliaryStatements 为打开既有库时也需确保存在的辅助表/索引。
 */
export interface SchemaFragment {
	readonly id: string
	readonly coreTables?: readonly string[]
	readonly statements: readonly string[]
	readonly auxiliaryStatements?: readonly string[]
}
