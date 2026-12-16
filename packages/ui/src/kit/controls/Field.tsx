import type { ReactNode } from 'react'
import styles from './Field.module.css'

/** 标签 + 控件 + 提示的标准表单字段（label 元素包住控件，点击标签聚焦控件） */
export function Field({
	label,
	children,
	hint,
	htmlFor,
	className,
}: {
	label: ReactNode
	children: ReactNode
	hint?: ReactNode
	htmlFor?: string
	className?: string
}) {
	return (
		<label
			htmlFor={htmlFor}
			className={[styles.field, className].filter(Boolean).join(' ')}
		>
			<span className={styles.fieldLabel}>{label}</span>
			{children}
			{hint ? <span className={styles.hint}>{hint}</span> : null}
		</label>
	)
}
