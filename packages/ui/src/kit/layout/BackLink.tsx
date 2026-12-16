import { ChevronLeft } from 'lucide-react'
import styles from './BackLink.module.css'

export interface BackLinkProps {
	label: string
	onClick?: () => void
	disabled?: boolean
	className?: string
	testId?: string
}

/** T1 标准二级页返回链接：单左箭头 + 父级名。 */
export function BackLink({
	label,
	onClick,
	disabled,
	className,
	testId,
}: BackLinkProps) {
	return (
		<button
			type="button"
			className={className ? `${styles.back} ${className}` : styles.back}
			onClick={onClick}
			disabled={disabled}
			data-testid={testId}
		>
			<ChevronLeft size={14} strokeWidth={1.8} aria-hidden="true" />
			<span>{label}</span>
		</button>
	)
}
