import styles from './Slider.module.css'

/** 滑杆（速度/并发等连续值）；右侧读数是等宽数字，跳位不抖 */
export function Slider({
	value,
	onChange,
	min = 0,
	max = 100,
	step = 1,
	suffix,
	showReadout = true,
	disabled,
	'aria-label': ariaLabel,
	className,
}: {
	value: number
	onChange: (value: number) => void
	min?: number
	max?: number
	step?: number
	suffix?: string
	showReadout?: boolean
	disabled?: boolean
	'aria-label'?: string
	className?: string
}) {
	return (
		<div className={[styles.slider, className].filter(Boolean).join(' ')}>
			<input
				type="range"
				className={styles.sliderInput}
				min={min}
				max={max}
				step={step}
				value={value}
				disabled={disabled}
				aria-label={ariaLabel}
				onChange={(event) => onChange(Number(event.target.value))}
			/>
			{showReadout ? (
				<span className={styles.sliderReadout}>
					{value}
					{suffix}
				</span>
			) : null}
		</div>
	)
}
