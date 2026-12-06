import { Check, CircleAlert } from 'lucide-react'
import { Spinner } from '../../../components'
import { msg, scoped } from '../../../i18n'
import type { StyleStepName, StyleStepState } from '../api'
import styles from './StyleDetailPage.module.css'

const t = scoped('styles')

export const stepOrder: readonly StyleStepName[] = [
	'classify',
	'describe',
	'samples',
	'trial',
]

export const stepTestId: Record<StyleStepName, string> = {
	classify: 'style-step-classify',
	describe: 'style-step-describe',
	samples: 'style-step-samples',
	trial: 'style-step-trial',
}

// msg() 标记提取键：t() 的实参是非字面量，提取器靠 msg 把这些串收进目录。
const stepLabelKey: Record<StyleStepName, string> = {
	classify: msg('整理参考图'),
	describe: msg('写描述'),
	samples: msg('生成样本'),
	trial: msg('试画'),
}

/**
 * 四步进度指示：视觉沿用控件库 Stepper 的编号 + 连接线做法，
 * 但步骤项需要携带 data-state / data-testid（e2e 锚点）与失败图标，
 * 共享 Stepper 不开放这些属性，因此详情页自带这一份实现。
 * 停止（中断）的步在落盘上是 pending，与尚未跑的步同样呈现——不是失败。
 */
export function StyleStepper({
	steps,
	className,
}: {
	steps: Record<StyleStepName, { state: StyleStepState }>
	className?: string
}) {
	return (
		<div
			className={[styles.stepper, className].filter(Boolean).join(' ')}
			data-testid="style-stepper"
		>
			{stepOrder.map((name, index) => {
				const state = steps[name].state
				const failed = state === 'failed'
				const visual =
					state === 'running'
						? styles.stepCurrent
						: failed
							? styles.stepFailed
							: state === 'done'
								? styles.stepPassed
								: styles.stepFuture
				return (
					<div key={name} className={styles.stepperItem}>
						<div
							className={[styles.step, visual].join(' ')}
							data-testid={stepTestId[name]}
							data-state={state}
						>
							{failed ? (
								<CircleAlert size={14} strokeWidth={1.8} aria-hidden="true" />
							) : state === 'done' ? (
								<Check size={14} strokeWidth={1.8} aria-hidden="true" />
							) : state === 'running' ? (
								<Spinner size={12} className={styles.stepSpinner} />
							) : (
								<span className={styles.stepIndex}>{index + 1}</span>
							)}
							<span className="label-caps label-caps-zh">
								{t(stepLabelKey[name])}
							</span>
						</div>
						{index < stepOrder.length - 1 ? (
							<div
								className={`${styles.connector} ${state === 'done' ? styles.connectorPassed : ''}`}
							/>
						) : null}
					</div>
				)
			})}
		</div>
	)
}
