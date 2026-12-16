import type { InputHTMLAttributes, Ref } from 'react'
import styles from './TextInput.module.css'

export function TextInput({
	value,
	onChange,
	type = 'text',
	className,
	style,
	disabled,
	...rest
}: Omit<
	InputHTMLAttributes<HTMLInputElement>,
	'value' | 'onChange' | 'type'
> & {
	value: string
	onChange?: (v: string) => void
	/** 需要命令式访问（focus / 挂载即聚焦）时传入。 */
	ref?: Ref<HTMLInputElement>
	type?:
		| 'text'
		| 'password'
		| 'search'
		| 'url'
		| 'email'
		| 'number'
		| 'date'
		| 'month'
}) {
	return (
		<input
			{...rest}
			className={[styles.input, className].filter(Boolean).join(' ')}
			type={type}
			style={style}
			value={value}
			disabled={disabled}
			onChange={(event) => onChange?.(event.target.value)}
		/>
	)
}
