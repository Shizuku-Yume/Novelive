import type { KeyboardEvent, ReactNode } from 'react'
import { useId, useRef } from 'react'
import styles from './SegmentedTabs.module.css'
import { SlidingIndicator } from './SlidingIndicator'

export interface SegmentedTabItem<T extends string> {
	value: T
	label: ReactNode
	/** 附加在标签后的徽标（计数、提示点等） */
	badge?: ReactNode
	disabled?: boolean
	/** e2e 锚点：透传到该项按钮的 data-testid */
	testId?: string
}

/**
 * 分段控件（2–5 个选项的唯一正确写法；更多选项才用下拉）。
 * 外容器 36px / 内按钮 28px；选中块是 <SlidingIndicator> 的滑动底色，
 * tab 本体只过渡字色。键盘：←→ 在项间移动（跳过 disabled），Home/End 到两端。
 * 传入 `id` 时自动完成 tab ↔ tabpanel 的 aria 配对。
 */
export function SegmentedTabs<T extends string>({
	items,
	value,
	onChange,
	ariaLabel,
	size = 'md',
	fullWidth,
	className,
	id,
}: {
	items: readonly SegmentedTabItem<T>[]
	value: T
	onChange: (value: T) => void
	ariaLabel?: string
	size?: 'md' | 'sm'
	fullWidth?: boolean
	className?: string
	/** 作为 tab 与 panel 元素 ID 的公共前缀 */
	id?: string
}) {
	const baseId = useId()
	const tabsId = id ?? baseId
	const listRef = useRef<HTMLDivElement | null>(null)

	function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
		const enabled = items.filter((item) => !item.disabled)
		const index = enabled.findIndex((item) => item.value === value)
		const next = {
			ArrowRight: index + 1,
			ArrowLeft: index - 1,
			Home: 0,
			End: enabled.length - 1,
		}[event.key]
		if (next === undefined || index === -1 || enabled.length === 0) return
		event.preventDefault()
		const item = enabled[(next + enabled.length) % enabled.length]
		onChange(item.value)
		document.getElementById(`${tabsId}-tab-${item.value}`)?.focus()
	}

	return (
		<div
			ref={listRef}
			className={[
				styles.tabs,
				size === 'sm' && styles.sm,
				fullWidth && styles.fullWidth,
				className,
			]
				.filter(Boolean)
				.join(' ')}
			role="tablist"
			aria-label={ariaLabel}
			onKeyDown={onKeyDown}
		>
			<SlidingIndicator
				containerRef={listRef}
				activeSelector='[aria-selected="true"]'
				axis="both"
				className={styles.indicator}
			/>
			{items.map((item) => {
				const selected = item.value === value
				return (
					<button
						key={item.value}
						id={`${tabsId}-tab-${item.value}`}
						type="button"
						role="tab"
						aria-selected={selected}
						aria-controls={id ? `${id}-panel-${item.value}` : undefined}
						aria-disabled={item.disabled || undefined}
						disabled={item.disabled}
						tabIndex={selected ? 0 : -1}
						data-testid={item.testId}
						className={styles.tab}
						onClick={() => onChange(item.value)}
					>
						{item.label}
						{item.badge ? (
							<span className={styles.badge}>{item.badge}</span>
						) : null}
					</button>
				)
			})}
		</div>
	)
}
