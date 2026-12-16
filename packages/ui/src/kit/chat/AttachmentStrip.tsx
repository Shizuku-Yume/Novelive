import { X } from 'lucide-react'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import styles from './AttachmentStrip.module.css'

const t = scoped('kit')

export interface ChatAttachment {
	readonly id: string
	readonly name: string
	readonly src: string
}

export interface AttachmentStripProps {
	items: readonly ChatAttachment[]
	onRemove?: (id: string) => void
	onPreview?: (item: ChatAttachment) => void
	removeLabel?: string
	className?: string
	testId?: string
}

/** 会话图片附件条：固定 64px 方格缩略图（--tile-strip-h），
    悬停/键盘聚焦时右上角浮出移除按钮；传入 onPreview 时整格可点击预览。 */
export function AttachmentStrip({
	items,
	onRemove,
	onPreview,
	removeLabel,
	className,
	testId,
}: AttachmentStripProps) {
	if (items.length === 0) return null
	return (
		<div
			className={[styles.strip, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{items.map((item) => (
				<span key={item.id} className={styles.item}>
					{onPreview ? (
						<button
							type="button"
							className={styles.thumb}
							title={item.name}
							aria-label={item.name}
							onClick={() => onPreview(item)}
						>
							<img src={item.src} alt={item.name} decoding="async" />
						</button>
					) : (
						<span className={styles.thumb}>
							<img src={item.src} alt={item.name} decoding="async" />
						</span>
					)}
					{onRemove ? (
						<IconButton
							className={styles.remove}
							icon={X}
							size="sm"
							variant="secondary"
							label={removeLabel ?? t('移除图片')}
							onClick={() => onRemove(item.id)}
						/>
					) : null}
				</span>
			))}
		</div>
	)
}
