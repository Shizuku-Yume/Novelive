import { Fragment, isValidElement, type ReactNode } from 'react'
import styles from './MetaLine.module.css'

/** 元信息行：过滤 null/undefined/false/空串 后按 separator（默认 ·）串接，
    分隔符 aria-hidden 不进朗读流 */
export function MetaLine({
	items,
	separator = '·',
	className,
}: {
	items: readonly ReactNode[]
	separator?: ReactNode
	className?: string
}) {
	const visible = items.filter(
		(item) =>
			item !== null && item !== undefined && item !== false && item !== '',
	)
	// 条目自身内容派生确定性 key：元素优先取其显式 key，否则用文本；
	// 同值重复条目按出现次数追加序号，保证 key 唯一且不依赖数组下标
	const seen = new Map<string, number>()
	const entries = visible.map((item) => {
		const base =
			isValidElement(item) && item.key !== null
				? `k:${item.key}`
				: `v:${String(item)}`
		const dup = seen.get(base) ?? 0
		seen.set(base, dup + 1)
		return { item, key: dup === 0 ? base : `${base}~${dup}` }
	})
	return (
		<span className={[styles.meta, className].filter(Boolean).join(' ')}>
			{entries.map((entry, index) => (
				<Fragment key={entry.key}>
					{index > 0 && (
						<span className={styles.sep} aria-hidden="true">
							{separator}
						</span>
					)}
					{entry.item}
				</Fragment>
			))}
		</span>
	)
}
