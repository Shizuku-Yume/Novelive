import { Check } from 'lucide-react'
import styles from './Stepper.module.css'

/** 步骤指示器（向导类流程）：传入 onStepClick 后，已完成或可达步骤可直接点击回退/切换。 */
export function Stepper({
	steps,
	current,
	maxReachable,
	disabled,
	onStepClick,
	className,
}: {
	steps: string[]
	current: number
	/** 允许点击跳转的最高步骤下标（默认等于 current，即所有已走过的步骤可回退）。 */
	maxReachable?: number
	disabled?: boolean
	onStepClick?: (index: number) => void
	className?: string
}) {
	const reachable = maxReachable ?? current
	return (
		<div className={[styles.stepper, className].filter(Boolean).join(' ')}>
			{steps.map((step, index) => {
				const isCurrent = index === current
				const isPassed = index < current
				const canClick =
					Boolean(onStepClick) && !disabled && !isCurrent && index <= reachable
				const visualClass = isCurrent
					? styles.stepCurrent
					: isPassed
						? styles.stepPassed
						: index <= reachable
							? styles.stepReachable
							: styles.stepFuture
				const body = (
					<>
						{isPassed ? (
							<span className={styles.stepIndex}>
								<Check size={14} strokeWidth={1.8} aria-hidden="true" />
							</span>
						) : (
							<span className={styles.stepIndex}>{index + 1}</span>
						)}
						<span>{step}</span>
					</>
				)
				return (
					<div key={step} className={styles.stepperItem}>
						{canClick ? (
							<button
								type="button"
								className={[styles.step, styles.stepButton, visualClass].join(
									' ',
								)}
								onClick={() => onStepClick?.(index)}
							>
								{body}
							</button>
						) : (
							<div
								className={[styles.step, visualClass].join(' ')}
								aria-current={isCurrent ? 'step' : undefined}
							>
								{body}
							</div>
						)}
						{index < steps.length - 1 ? (
							<div
								className={`${styles.connector} ${isPassed ? styles.connectorPassed : ''}`}
							/>
						) : null}
					</div>
				)
			})}
		</div>
	)
}
