import { X } from 'lucide-react'
import { useState } from 'react'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { ImageLightbox } from '../media/ZoomImage'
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
    悬停/键盘聚焦时右上角浮出移除按钮；整格可点击预览。 */
export function AttachmentStrip({
	items,
	onRemove,
	onPreview,
	removeLabel,
	className,
	testId,
}: AttachmentStripProps) {
	const [preview, setPreview] = useState<ChatAttachment>()
	if (items.length === 0) return null
	return (
		<div
			className={[styles.strip, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{items.map((item) => (
				<span key={item.id} className={styles.item}>
					<button
						type="button"
						className={styles.thumb}
						title={item.name}
						aria-label={item.name}
						onClick={() => (onPreview ?? setPreview)(item)}
					>
						<img src={item.src} alt={item.name} decoding="async" />
					</button>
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
			<ImageLightbox
				open={!!preview}
				src={preview?.src ?? ''}
				alt={preview?.name ?? ''}
				onClose={() => setPreview(undefined)}
			/>
		</div>
	)
}
