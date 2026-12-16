import { type LucideIcon, X } from 'lucide-react'
import { scoped } from '../../i18n'
import styles from './FocusChip.module.css'

const t = scoped('kit')

export interface FocusChipProps {
	label: string
	category?: string
	thumbnailSrc?: string
	thumbnailAlt?: string
	icon?: LucideIcon
	active?: boolean
	onClick?: () => void
	onRemove?: () => void
	removeLabel?: string
	className?: string
	testId?: string
}

export function FocusChip({
	label,
	category,
	thumbnailSrc,
	thumbnailAlt,
	icon: Icon,
	active = false,
	onClick,
	onRemove,
	removeLabel,
	className,
	testId,
}: FocusChipProps) {
	const content = (
		<>
			{thumbnailSrc && (
				<img
					className={styles.thumb}
					src={thumbnailSrc}
					alt={thumbnailAlt ?? label}
				/>
			)}
			{Icon && (
				<Icon
					size={13}
					strokeWidth={1.8}
					className={styles.icon}
					aria-hidden="true"
				/>
			)}
			{category && <span className={styles.category}>{category}</span>}
			<span className={styles.label} title={label}>
				{label}
			</span>
		</>
	)

	return (
		<span
			className={[styles.chip, className].filter(Boolean).join(' ')}
			data-active={active ? 'true' : 'false'}
			data-testid={testId}
		>
			{onClick ? (
				<button
					type="button"
					className={[styles.body, styles.bodyInteractive].join(' ')}
					onClick={onClick}
					aria-pressed={active ? true : undefined}
				>
					{content}
				</button>
			) : (
				<span className={styles.body}>{content}</span>
			)}
			{onRemove && (
				<button
					type="button"
					className={styles.remove}
					onClick={onRemove}
					aria-label={removeLabel ?? t('移除定位焦点')}
				>
					<X size={12} strokeWidth={1.8} aria-hidden="true" />
				</button>
			)}
		</span>
	)
}
