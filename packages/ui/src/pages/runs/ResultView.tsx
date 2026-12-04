import { scoped } from '../../i18n'
import styles from './Runs.module.css'

const t = scoped('runs')

/**
 * 通用结构化结果视图：未知操作的 result 按 字段标签 + 值 递归渲染，
 * 绝不渲染原始 JSON。内部实现字段（id/hash/path 键）整条舍弃。
 */

/** 内部实现字段（id/hash/path 键）：任意深度整条舍弃，绝不上屏。 */
const hiddenKeys: Record<string, true> = {
	id: true,
	path: true,
	hash: true,
	inputHash: true,
	cachePath: true,
	archivePath: true,
	runId: true,
	workflowId: true,
	scopeKey: true,
}

function primitiveText(value: string | number | boolean | null): string {
	if (value === null) return t('无')
	if (typeof value === 'boolean') return value ? t('是') : t('否')
	return String(value)
}

export function StructuredResult({
	value,
	name,
	depth = 0,
}: {
	value: unknown
	name?: string
	depth?: number
}) {
	if (
		value === null ||
		value === undefined ||
		typeof value === 'string' ||
		typeof value === 'number' ||
		typeof value === 'boolean'
	) {
		if (value === undefined) return null
		const text = primitiveText(value)
		if (!text.trim()) return null
		return (
			<div className={styles.promptFact}>
				{name ? <dt>{name}</dt> : null}
				<dd className={depth === 0 ? styles.scriptText : undefined}>{text}</dd>
			</div>
		)
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return null
		const allPrimitive = value.every(
			(item) =>
				item === null ||
				typeof item === 'string' ||
				typeof item === 'number' ||
				typeof item === 'boolean',
		)
		if (allPrimitive)
			return (
				<div className={styles.promptFact}>
					{name ? <dt>{name}</dt> : null}
					<dd>
						{value
							.map((item) => primitiveText(item))
							.filter((text) => text.trim())
							.join(t('；'))}
					</dd>
				</div>
			)
		return (
			<div className={styles.promptFact}>
				{name ? <dt>{name}</dt> : null}
				<dd>
					<ul className={styles.findingList}>
						{value.map((item, index) => (
							// 结构化结果数组没有稳定 id：内容是纯数据，按序渲染不交互，
							// index 键在这里没有重排风险。
							// biome-ignore lint/suspicious/noArrayIndexKey: 数据无身份键
							<li key={index} className={styles.finding}>
								<StructuredResult value={item} depth={depth + 1} />
							</li>
						))}
					</ul>
				</dd>
			</div>
		)
	}
	if (typeof value === 'object') {
		const entries = Object.entries(value).filter(
			([key, item]) => hiddenKeys[key] !== true && item !== undefined,
		)
		if (entries.length === 0) return null
		return (
			<dl className={styles.promptFacts}>
				{entries.map(([key, item]) => (
					<StructuredResult
						key={key}
						value={item}
						name={key}
						depth={depth + 1}
					/>
				))}
			</dl>
		)
	}
	return null
}
