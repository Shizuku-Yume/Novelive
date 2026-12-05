import { memo, useEffect, useRef, useState } from 'react'
import { scoped } from '../../i18n'
import styles from './UndoToast.module.css'
import type { ConflictItem } from './useBibleProjection'

const t = scoped('bible')

/**
 * 保留原值后的 6 秒撤销/补理由提示（设定集专属，不用共享 Toast——
 * 共享 Toast 不支持双动作、行内输入与 data-testid）。
 * 6 秒窗口由 hook 的延迟提交提供：窗口内点「撤销」后端从未变更、冲突原地恢复；
 * 点「添加理由」展开行内输入，提交即提前结算拒绝。
 */
export const UndoToast = memo(function UndoToast({
	item,
	onUndo,
	onAddReason,
}: {
	item: ConflictItem
	onUndo: (item: ConflictItem) => void
	onAddReason: (item: ConflictItem, reason: string) => void
}) {
	const [addingReason, setAddingReason] = useState(false)
	const [reason, setReason] = useState('')
	const inputRef = useRef<HTMLInputElement | null>(null)

	useEffect(() => {
		if (addingReason) inputRef.current?.focus()
	}, [addingReason])

	const commitReason = () => {
		const trimmed = reason.trim()
		if (!trimmed) return
		onAddReason(item, trimmed)
	}

	return (
		<div
			className={`glass-panel ${styles.toast}`}
			data-testid="bible-undo-toast"
			role="status"
		>
			<span className={styles.text}>
				{t('已保留原值 · {{title}}', { title: item.entryTitle })}
			</span>
			{addingReason ? (
				<>
					<input
						ref={inputRef}
						className={`nl-input ${styles.reasonInput}`}
						value={reason}
						placeholder={t('拒绝理由（可选）')}
						aria-label={t('拒绝理由')}
						onChange={(event) => setReason(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === 'Enter') {
								event.preventDefault()
								commitReason()
							}
						}}
					/>
					<button
						type="button"
						className={styles.action}
						disabled={!reason.trim()}
						onClick={commitReason}
					>
						{t('保存理由')}
					</button>
				</>
			) : (
				<>
					<button
						type="button"
						className={styles.action}
						onClick={() => onUndo(item)}
					>
						{t('撤销')}
					</button>
					<button
						type="button"
						className={styles.actionGhost}
						onClick={() => setAddingReason(true)}
					>
						{t('添加理由')}
					</button>
				</>
			)}
		</div>
	)
})

/** 撤销提示堆叠容器：固定在顶栏下方居中，与共享 Toast 同一视觉位置 */
export function UndoToastStack({
	items,
	onUndo,
	onAddReason,
}: {
	items: readonly ConflictItem[]
	onUndo: (item: ConflictItem) => void
	onAddReason: (item: ConflictItem, reason: string) => void
}) {
	if (!items.length) return null
	return (
		<div className={styles.stack}>
			{items.map((item) => (
				<UndoToast
					key={item.key}
					item={item}
					onUndo={onUndo}
					onAddReason={onAddReason}
				/>
			))}
		</div>
	)
}
