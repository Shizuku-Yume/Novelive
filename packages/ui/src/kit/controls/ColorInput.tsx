import type { InputHTMLAttributes } from 'react'
import styles from './ColorInput.module.css'

/**
 * 颜色选择：表面层只出现共享原语，原生 <input type="color"> 只存在于本组件内部。
 */
export function ColorInput({
	value,
	onChange,
	className,
	disabled,
	...rest
}: Omit<
	InputHTMLAttributes<HTMLInputElement>,
	'value' | 'onChange' | 'type' | 'className'
> & {
	value: string
	onChange?: (v: string) => void
	className?: string
}) {
	return (
		<span
			className={[styles.colorInputShell, className].filter(Boolean).join(' ')}
		>
			<input
				{...rest}
				className={styles.colorInput}
				type="color"
				value={value}
				disabled={disabled}
				onChange={(event) => onChange?.(event.target.value)}
			/>
		</span>
	)
}
