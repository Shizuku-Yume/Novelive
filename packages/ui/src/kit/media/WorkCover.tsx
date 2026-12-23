import { useState } from 'react'
import { FadeImage } from './FadeImage'
import { type CoverMotif, GradientCover } from './GradientCover'
import styles from './WorkCover.module.css'

export type WorkCoverSize = 'fill' | 'sm' | 'notice'

export type WorkCoverProps = {
	seed: string
	/** 已解析的封面图片 URL；未提供或加载失败时回退到 `GradientCover`。 */
	coverUrl?: string
	title?: string
	author?: string
	compact?: boolean
	motif?: CoverMotif
	gradient?: string
	/** 尺寸档：fill=铺满父容器（默认）；sm=32px 小封面；notice=28px 通知封面。 */
	size?: WorkCoverSize
	className?: string
	imageClassName?: string
	/** 封面图片元素上的 `data-testid`；缺省使用 `work-cover-image`。 */
	testId?: string
	/** 封面所在界面区域（写入 `data-cover-surface`）。 */
	surface?: string
}

/**
 * 作品封面：优先显示已生成的主视觉图片；
 * 未提供 `coverUrl` 或图片加载失败时回退到 `GradientCover`。
 * `coverUrl` 变化时自动清除失败状态并重试加载。
 * `size` 为 `sm`/`notice` 时输出固定尺寸的圆角小封面框（4:3、--shadow-chip、hairline 内描边）。
 */
export function WorkCover({
	seed,
	coverUrl,
	title,
	author,
	compact,
	motif,
	gradient,
	size = 'fill',
	className,
	imageClassName,
	testId = 'work-cover-image',
	surface,
}: WorkCoverProps) {
	const [failedUrl, setFailedUrl] = useState<string | null>(null)
	const [previousUrl, setPreviousUrl] = useState(coverUrl)
	if (previousUrl !== coverUrl) {
		setPreviousUrl(coverUrl)
		setFailedUrl(null)
	}

	if (size !== 'fill') {
		return (
			<span
				className={[styles.frame, className].filter(Boolean).join(' ')}
				data-cover-size={size}
				data-cover-surface={surface}
			>
				{coverUrl && failedUrl !== coverUrl ? (
					<FadeImage
						src={coverUrl}
						alt=""
						aria-hidden="true"
						className={
							imageClassName
								? `${styles.image} ${imageClassName}`
								: styles.image
						}
						data-work-cover="image"
						data-cover-surface={surface}
						data-testid={testId}
						onError={() => setFailedUrl(coverUrl)}
					/>
				) : (
					<GradientCover
						seed={seed}
						title={title}
						author={author}
						compact
						motif={motif}
						gradient={gradient}
						surface={surface}
					/>
				)}
			</span>
		)
	}

	if (coverUrl && failedUrl !== coverUrl) {
		return (
			<FadeImage
				src={coverUrl}
				alt=""
				aria-hidden="true"
				className={
					imageClassName ? `${styles.image} ${imageClassName}` : styles.image
				}
				data-work-cover="image"
				data-cover-surface={surface}
				data-testid={testId}
				onError={() => setFailedUrl(coverUrl)}
			/>
		)
	}

	return (
		<GradientCover
			seed={seed}
			title={title}
			author={author}
			compact={compact}
			motif={motif}
			gradient={gradient}
			surface={surface}
			className={className}
		/>
	)
}
