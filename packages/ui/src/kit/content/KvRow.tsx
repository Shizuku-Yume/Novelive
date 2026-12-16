import type { ReactNode } from 'react'
import styles from './KvRow.module.css'

/** 键值行：左侧安静 label（13px/500 变体色），右侧内容；
    labelWidth="wide" 用于 140px 长标签列，align="start" 顶对齐多行值 */
export function KvRow({
	label,
	children,
	labelWidth = 'default',
	align = 'center',
	className,
}: {
	label: ReactNode
	children: ReactNode
	labelWidth?: 'default' | 'wide'
	align?: 'center' | 'start'
	className?: string
}) {
	const classes = [
		styles.kv,
		labelWidth === 'wide' && styles.wide,
		align === 'start' && styles.alignStart,
		className,
	]
		.filter(Boolean)
		.join(' ')
	return (
		<div className={classes}>
			<span className={styles.label}>{label}</span>
			<span className={styles.value}>{children}</span>
		</div>
	)
}
