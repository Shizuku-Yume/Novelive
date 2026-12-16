import styles from './Toggle.module.css'

/** 开关（设置 / Provider 通用），role="switch" + aria-checked */
export function Toggle({
	on,
	onChange,
	disabled,
	title,
	'aria-label': ariaLabel,
	'data-testid': testId,
}: {
	on: boolean
	onChange: (next: boolean) => void
	disabled?: boolean
	title?: string
	'aria-label'?: string
	'data-testid'?: string
}) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={on}
			aria-label={ariaLabel}
			disabled={disabled}
			data-testid={testId}
			onClick={() => onChange(!on)}
			title={title}
			className={`${styles.toggle} ${on ? styles.toggleOn : ''}`}
		>
			<span className={styles.knob} />
		</button>
	)
}
