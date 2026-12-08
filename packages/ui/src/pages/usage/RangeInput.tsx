import { Calendar } from 'lucide-react'
import { i18n } from '../../i18n'
import { formatPeriodDisplay, formatPlaceholder } from './date-format'
import styles from './UsagePage.module.css'
import type { Granularity } from './usage-data'

/** 日期/月范围输入：原生 input[type=date|month] 负责交互、校验与无障碍，
    lang 钉在 UI 语言上；未聚焦时原生编辑文本透明、用覆盖层展示本地化格式，
    规避 Linux Chromium/Electron 无视 lang、按系统区域显示 mm/dd/yyyy 的问题。 */
export function RangeInput({
	granularity,
	ariaLabel,
	value,
	min,
	max,
	onChange,
}: {
	granularity: Granularity
	ariaLabel: string
	value: string
	min?: string
	max?: string
	onChange: (value: string) => void
}) {
	return (
		<span className={styles.dateField}>
			<input
				type={granularity === 'month' ? 'month' : 'date'}
				lang={i18n.language}
				className={`nl-input ${styles.rangeInput}`}
				aria-label={ariaLabel}
				value={value}
				min={min}
				max={max}
				onChange={(event) => onChange(event.target.value)}
			/>
			<span className={styles.dateOverlay} aria-hidden="true">
				{value ? (
					formatPeriodDisplay(value, granularity)
				) : (
					<span className={styles.datePlaceholder}>
						{formatPlaceholder(granularity)}
					</span>
				)}
			</span>
			<Calendar
				className={styles.dateIcon}
				size={14}
				strokeWidth={1.8}
				aria-hidden="true"
			/>
		</span>
	)
}
