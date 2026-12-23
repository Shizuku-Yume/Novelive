import { X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { usePresence, useRetained } from '../motion/Motion'
import { FadeImage } from './FadeImage'
import imageLightboxStyles from './ImageLightbox.module.css'
import styles from './ZoomImage.module.css'

const t = scoped('kit')

export type ZoomImageCap = 'default' | 'location' | 'remaining'

export type ZoomImageProps = {
	src: string
	alt: string
	/** 高度上限档：default=min(420px,45vh) / location=min(360px,40vh) / remaining=按自身内容排布（最高 100vh-360px）。 */
	cap?: ZoomImageCap
	/** 图片下方说明，永不叠图。 */
	caption?: ReactNode
	/** 可点击放大：未传 onZoom 时打开内置灯箱（Esc 关闭）。 */
	zoomable?: boolean
	onZoom?: () => void
	className?: string
	testId?: string
}

/** 全屏毛玻璃灯箱：圆角取 --radius-media-hero，点击遮罩或按 Esc 关闭。 */
export function ImageLightbox({
	open,
	src,
	alt,
	onClose,
}: {
	open: boolean
	src: string
	alt: string
	onClose: () => void
}) {
	const { mounted, state } = usePresence(open)
	const shown = useRetained({ src, alt }, open)
	const close = useRef<HTMLButtonElement>(null)

	useEffect(() => {
		if (!open) return
		const trigger = document.activeElement
		close.current?.focus({ preventScroll: true })
		return () => {
			if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true })
		}
	}, [open])

	useEffect(() => {
		if (!open) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.preventDefault()
				event.stopPropagation()
				onClose()
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [open, onClose])

	if (!mounted) return null
	return createPortal(
		<div
			className={imageLightboxStyles.lightbox}
			data-state={state}
			role="dialog"
			aria-modal="true"
			aria-label={shown.alt}
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose()
			}}
			onKeyDown={(event) => {
				if (event.key === 'Tab') event.preventDefault()
				if (event.key === 'Escape') {
					event.preventDefault()
					event.stopPropagation()
					onClose()
				}
			}}
		>
			<ZoomImage
				src={shown.src}
				alt={shown.alt}
				cap="default"
				className={imageLightboxStyles.lightboxZoom}
			/>
			<IconButton
				ref={close}
				icon={X}
				label={t('关闭')}
				onClick={onClose}
				className={imageLightboxStyles.lightboxClose}
			/>
		</div>,
		document.body,
	)
}

/** 主图：contain 呈现、三档高度上限（data-zoom-cap）与 1px hairline 内描边。 */
export function ZoomImage({
	src,
	alt,
	cap = 'default',
	caption,
	zoomable,
	onZoom,
	className,
	testId,
}: ZoomImageProps) {
	const [zoomOpen, setZoomOpen] = useState(false)

	const image = (
		<FadeImage src={src} alt={alt} className={styles.img} data-zoom-img="" />
	)

	return (
		<figure
			className={[styles.zoom, className].filter(Boolean).join(' ')}
			data-zoom-cap={cap}
			data-testid={testId}
		>
			<div className={styles.frame}>
				{zoomable ? (
					<button
						type="button"
						className={styles.hit}
						aria-label={alt}
						onClick={onZoom ?? (() => setZoomOpen(true))}
					>
						{image}
					</button>
				) : (
					image
				)}
			</div>
			{caption != null ? (
				<figcaption className={styles.caption}>{caption}</figcaption>
			) : null}
			<ImageLightbox
				open={zoomOpen}
				src={src}
				alt={alt}
				onClose={() => setZoomOpen(false)}
			/>
		</figure>
	)
}
