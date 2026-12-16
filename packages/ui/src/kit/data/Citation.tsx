import { ArrowUpRight } from 'lucide-react'
import styles from './Citation.module.css'

export interface CitationProps {
	label: string
	excerpt?: string
	onClick?: () => void
	disabled?: boolean
	className?: string
	testId?: string
}

/** 原文位置引用：点击跳转到对应章节段落，可附带一行静默摘录 */
export function Citation({
	label,
	excerpt,
	onClick,
	disabled = false,
	className,
	testId,
}: CitationProps) {
	const hasExcerpt = Boolean(excerpt)
	return (
		<button
			type="button"
			className={[styles.citation, hasExcerpt && styles.withExcerpt, className]
				.filter(Boolean)
				.join(' ')}
			onClick={onClick}
			disabled={disabled}
			title={excerpt || label}
			data-testid={testId}
		>
			<span className={styles.head}>
				<span className={styles.label}>{label}</span>
				<ArrowUpRight
					size={12}
					strokeWidth={1.8}
					className={styles.icon}
					aria-hidden="true"
				/>
			</span>
			{hasExcerpt ? <span className={styles.excerpt}>{excerpt}</span> : null}
		</button>
	)
}
