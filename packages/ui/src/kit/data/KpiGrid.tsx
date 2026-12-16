import styles from './KpiGrid.module.css'

export interface KpiGridItem<Id extends string = string> {
	readonly id: Id
	readonly label: string
	readonly value: string | number
	readonly detail?: string
	/** 兼容保留字段：顶部色标已按 06 复核移除渲染，仅保留类型不破坏既有调用方 */
	readonly accentIndex?: 1 | 2 | 3 | 4 | 5 | 6
}

export interface KpiGridProps<Id extends string = string> {
	items: readonly KpiGridItem<Id>[]
	selection?: {
		label: string
		value: Id
		onChange: (id: Id) => void
	}
	className?: string
	testId?: string
}

/** 指标格：KPI 卡网格（用量页五格：调用 / 输入 / 输出 / 缓存读取 / 图片）。 */
export function KpiGrid<Id extends string>({
	items,
	selection,
	className,
	testId,
}: KpiGridProps<Id>) {
	const Grid = selection ? 'fieldset' : 'div'
	return (
		<Grid
			className={[styles.grid, className].filter(Boolean).join(' ')}
			aria-label={selection?.label}
			data-testid={testId}
		>
			{items.map((item) => {
				const content = (
					<>
						<span className={styles.label}>{item.label}</span>
						<strong className={`tabular-nums ${styles.value}`}>
							{item.value}
						</strong>
						{item.detail ? (
							<span className={styles.detail}>{item.detail}</span>
						) : null}
					</>
				)
				return selection ? (
					<button
						type="button"
						key={item.id}
						className={styles.card}
						aria-pressed={selection.value === item.id}
						onClick={() => selection.onChange(item.id)}
					>
						{content}
					</button>
				) : (
					<div key={item.id} className={styles.card}>
						{content}
					</div>
				)
			})}
		</Grid>
	)
}
