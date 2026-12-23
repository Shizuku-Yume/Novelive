import { Check, ZoomIn } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { FadeImage } from './FadeImage'
import styles from './Tile.module.css'
import { TileActions } from './TileActions'
import { ImageLightbox } from './ZoomImage'

export type TileVariant =
	| 'expression'
	| 'portrait'
	| 'scene'
	| 'look'
	| 'style'
	| 'redraw'
	| 'strip'
	| 'thumb'
	| 'cover'
	| 'avatar'
export type TileStripAspect = 'scene' | 'cast'
export type TileCoverSize = 'default' | 'notice'
export type TileAvatarSize = 'sm' | 'md'

export type TileProps = {
	variant: TileVariant
	src?: string
	fit?: 'cover' | 'contain'
	alt?: string
	/** 图格下方说明文字，永不叠加在图上。 */
	caption?: ReactNode
	/** 悬停/聚焦时浮现的操作区，通常放 <TileActions>。 */
	actions?: ReactNode
	/** 无 src 时的占位内容。 */
	fallback?: ReactNode
	/** 选中态：高对比外圈描边 + 右上角勾选标。 */
	selected?: boolean
	/** 出错态：error 色外圈描边。 */
	invalid?: boolean
	/** strip 档画面比例：scene=16:9（默认）/ cast=3:4。 */
	stripAspect?: TileStripAspect
	/** cover 档宽度：default=32px / notice=28px。 */
	coverSize?: TileCoverSize
	/** avatar 档尺寸：md=32px（默认）/ sm=24px。 */
	avatarSize?: TileAvatarSize
	onClick?: () => void
	/** 可点击时整图按钮的无障碍名；缺省回退到 img alt。 */
	ariaLabel?: string
	className?: string
	/** 追加到固定尺寸图框上的类名。 */
	frameClassName?: string
	testId?: string
}

function Avatar({
	src,
	alt,
	fallback,
}: Pick<TileProps, 'src' | 'alt' | 'fallback'>) {
	const [unavailable, setUnavailable] = useState(false)
	return unavailable ? (
		fallback
	) : (
		<FadeImage src={src} alt={alt ?? ''} onError={() => setUnavailable(true)} />
	)
}

/** 固定图格：尺寸全部取 --tile-* Token，不随窗口拉伸；caption 永远在图框下方。
    onClick 时整图渲染为 <button>（与 actions 平级，互不嵌套），焦点环显示在图框外圈。 */
export function Tile({
	variant,
	fit,
	src,
	alt,
	caption,
	actions,
	fallback,
	selected,
	invalid,
	stripAspect,
	coverSize,
	avatarSize,
	onClick,
	ariaLabel,
	className,
	frameClassName,
	testId,
}: TileProps) {
	const hit = useId()
	const media =
		src && variant === 'avatar' && fallback != null ? (
			<Avatar key={src} src={src} alt={alt} fallback={fallback} />
		) : src ? (
			<FadeImage src={src} alt={alt ?? ''} />
		) : (
			(fallback ?? null)
		)
	return (
		<figure
			className={[styles.tile, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<span
				className={[styles.frame, frameClassName].filter(Boolean).join(' ')}
				data-tile-frame=""
				data-image-fit={fit}
				data-tile-variant={variant}
				data-strip-aspect={stripAspect}
				data-cover-size={coverSize}
				data-avatar-size={avatarSize}
				data-selected={selected ? 'true' : undefined}
				data-invalid={invalid ? 'true' : undefined}
			>
				{onClick ? (
					<button
						id={hit}
						type="button"
						className={styles.hit}
						onClick={onClick}
						aria-label={ariaLabel}
					>
						{media}
					</button>
				) : (
					media
				)}
				{actions}
				{selected ? (
					<span className={styles.selectedCheck} aria-hidden="true">
						<Check size={14} strokeWidth={1.8} aria-hidden="true" />
					</span>
				) : null}
			</span>
			{caption != null ? (
				<figcaption className={styles.caption}>
					{onClick ? <label htmlFor={hit}>{caption}</label> : caption}
				</figcaption>
			) : null}
		</figure>
	)
}

const t = scoped('kit')

/** 结果图直接预览；已有选择或跳转的图格保留主操作，放大入口与它平级。 */
export function ZoomTile({ onClick, ...props }: Omit<TileProps, 'actions'>) {
	const [open, setOpen] = useState(false)
	const { src, alt, ariaLabel } = props
	if (!src) return <Tile {...props} onClick={onClick} />
	const preview = () => setOpen(true)
	const name = alt || ariaLabel || t('查看大图')
	return (
		<>
			<Tile
				{...props}
				alt={name}
				onClick={onClick ?? preview}
				actions={
					onClick && (
						<TileActions className={styles.zoomAction}>
							<IconButton
								icon={ZoomIn}
								size="sm"
								variant="secondary"
								label={t('查看大图')}
								onClick={preview}
							/>
						</TileActions>
					)
				}
			/>
			<ImageLightbox
				open={open}
				src={src}
				alt={name}
				onClose={() => setOpen(false)}
			/>
		</>
	)
}
