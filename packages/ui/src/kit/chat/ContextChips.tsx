import styles from './ContextChips.module.css'
import { FocusChip } from './FocusChip'
import chip from './FocusChip.module.css'

export interface ContextChipItem {
	readonly id: string
	readonly label: string
	readonly kind?: string
}

export interface ContextChipsProps {
	items: readonly ContextChipItem[]
	onRemove?: (id: string) => void
	removeLabel?: string
	className?: string
	testId?: string
}

/** 会话上下文标签条：输入条上方的一行可移除定位标签（章、素材、图层等），
    --radius-tag 小胶囊；kind 作为安静的前缀分类。 */
export function ContextChips({
	items,
	onRemove,
	removeLabel,
	className,
	testId,
}: ContextChipsProps) {
	if (items.length === 0) return null
	return (
		<div
			className={[styles.chips, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{items.map((item) => (
				<FocusChip
					key={item.id}
					className={chip.context}
					label={item.label}
					category={item.kind}
					removeLabel={removeLabel}
					onRemove={onRemove ? () => onRemove(item.id) : undefined}
				/>
			))}
		</div>
	)
}
