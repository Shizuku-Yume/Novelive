import {
	CircleAlert,
	CircleCheck,
	Info,
	type LucideIcon,
	TriangleAlert,
} from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'
import styles from './Banner.module.css'

/** 页内横幅：info / warning / error / success */
export function Banner({
	kind = 'info',
	icon,
	children,
	action,
	className,
	style,
	testId,
}: {
	kind?: 'info' | 'warning' | 'error' | 'success'
	icon?: LucideIcon
	children: ReactNode
	action?: ReactNode
	className?: string
	style?: CSSProperties
	testId?: string
}) {
	const kindClass = {
		info: styles.bannerInfo,
		warning: styles.bannerWarning,
		error: styles.bannerError,
		success: styles.bannerSuccess,
	}[kind]
	const Icon =
		icon ??
		{
			info: Info,
			warning: TriangleAlert,
			error: CircleAlert,
			success: CircleCheck,
		}[kind]
	return (
		<div
			className={[styles.banner, kindClass, className]
				.filter(Boolean)
				.join(' ')}
			style={style}
			data-testid={testId}
		>
			<Icon size={17} strokeWidth={1.8} aria-hidden="true" />
			<div className={styles.bannerBody}>{children}</div>
			{action}
		</div>
	)
}
