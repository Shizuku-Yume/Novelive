import { Check } from 'lucide-react'
import type { ReactNode } from 'react'
import styles from './Checkbox.module.css'

/** 复选框 */
export function Checkbox({
	checked,
	onChange,
	label,
	disabled,
	className,
}: {
	checked: boolean
	onChange: (checked: boolean) => void
	label?: ReactNode
	disabled?: boolean
	className?: string
}) {
	return (
		<label
			className={[
				styles.checkLabel,
				disabled && styles.checkLabelDisabled,
				className,
			]
				.filter(Boolean)
				.join(' ')}
		>
			<input
				type="checkbox"
				className={styles.checkInput}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
			<span
				className={`${styles.checkBox} ${checked ? styles.checkBoxActive : ''}`}
			>
				{checked ? (
					<Check size={11} strokeWidth={1.8} aria-hidden="true" />
				) : null}
			</span>
			{label ? <span>{label}</span> : null}
		</label>
	)
}
