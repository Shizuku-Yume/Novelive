import type { ReactNode } from 'react'
import { useState } from 'react'
import styles from './NumberInput.module.css'
import inputStyles from './TextInput.module.css'

/**
 * 数值输入：`''` 输入中是草稿态，能解析成数就实时上抛；
 * 失焦时收敛到 [min, max] 并退出草稿。undefined 表示「留空」。
 */
export function NumberInput({
	value,
	onChange,
	min,
	max,
	step = 1,
	placeholder,
	disabled,
	id,
	ariaLabel,
	suffix,
	className,
}: {
	value: number | '' | undefined
	onChange: (v: number | undefined) => void
	min?: number
	max?: number
	step?: number
	placeholder?: string
	disabled?: boolean
	id?: string
	ariaLabel?: string
	suffix?: ReactNode
	className?: string
}) {
	const [draft, setDraft] = useState<string | null>(null)
	const shown =
		draft ?? (value === undefined || value === '' ? '' : String(value))

	const emit = (raw: string) => {
		const trimmed = raw.trim()
		if (trimmed === '') {
			onChange(undefined)
			return
		}
		const parsed = Number(trimmed)
		if (Number.isFinite(parsed)) onChange(parsed)
	}

	return (
		<span className={[styles.shell, className].filter(Boolean).join(' ')}>
			<input
				id={id}
				type="number"
				inputMode="decimal"
				className={`${inputStyles.input} ${styles.input}`}
				value={shown}
				min={min}
				max={max}
				step={step}
				placeholder={placeholder}
				disabled={disabled}
				aria-label={ariaLabel}
				onChange={(event) => {
					setDraft(event.target.value)
					emit(event.target.value)
				}}
				onBlur={() => {
					setDraft(null)
					if (value === undefined || value === '') return
					const lo = min ?? -Infinity
					const hi = max ?? Infinity
					const clamped = Math.min(hi, Math.max(lo, value))
					if (clamped !== value) onChange(clamped)
				}}
			/>
			{suffix ? <span className={styles.suffix}>{suffix}</span> : null}
		</span>
	)
}
