import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import styles from './FollowGlobalField.module.css'
import { SegmentedTabs } from './SegmentedTabs'

const t = scoped('kit')

/**
 * 「跟随全局 / 本作自定」单控件（spec §9）：
 * 三列固定栅格：左标签、中固定宽 [跟随全局 | 本作自定] 分段控件、
 * 右侧跟随态展示当前全局值（高对比度），切到「本作自定」后展开 children 里的本作控件。
 */
export function FollowGlobalField({
	label,
	ariaLabel,
	globalValue,
	isCustom,
	onModeChange,
	followLabel,
	customLabel,
	children,
	className,
	testId,
}: {
	label: ReactNode
	ariaLabel?: string
	/** 当前全局生效值（跟随态显示在右侧列） */
	globalValue: ReactNode
	isCustom: boolean
	onModeChange: (custom: boolean) => void
	followLabel?: string
	customLabel?: string
	children?: ReactNode
	className?: string
	testId?: string
}) {
	const mode = isCustom ? 'custom' : 'follow'
	return (
		<div
			className={[styles.field, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.head}>
				<span className={styles.label}>{label}</span>
				<SegmentedTabs
					size="sm"
					ariaLabel={
						ariaLabel ?? (typeof label === 'string' ? label : undefined)
					}
					items={[
						{
							value: 'follow',
							label: followLabel ?? t('跟随全局'),
						},
						{
							value: 'custom',
							label: customLabel ?? t('本作自定'),
						},
					]}
					value={mode}
					onChange={(v) => onModeChange(v === 'custom')}
				/>
				<span className={styles.value}>{!isCustom ? globalValue : null}</span>
			</div>
			{isCustom ? <div className={styles.custom}>{children}</div> : null}
		</div>
	)
}
