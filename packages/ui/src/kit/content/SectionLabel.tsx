import type { ReactNode } from 'react'
import styles from './SectionLabel.module.css'

/** 分区小标题（原 components/Card.tsx 的 SectionLabel（v8 迁入 kit/content）） */
export function SectionLabel({
	children,
	className,
}: {
	children: ReactNode
	className?: string
}) {
	return (
		<div className={[styles.section, className].filter(Boolean).join(' ')}>
			{children}
		</div>
	)
}
