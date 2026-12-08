import { useState } from 'react'
import { type CoverMotif, GradientCover } from './GradientCover'
import styles from './WorkCover.module.css'

export type WorkCoverMainVisual = {
	src: string
	version: number
}

export type WorkCoverProps = {
	seed: string
	mainVisual?: WorkCoverMainVisual
	title?: string
	author?: string
	compact?: boolean
	motif?: CoverMotif
	gradient?: string
	className?: string
	imageClassName?: string
	/** 封面图片元素上的 `data-testid`；缺省使用 `work-cover-image`。 */
	testId?: string
	/** 封面所在界面区域（写入 `data-cover-surface`）。 */
	surface?: string
}

/**
 * 把主视觉缓存相对路径与版本号拼成 `novelive://cache/...?v=<version>` URL；
 * 缺失或宿主桥未注入时返回 undefined（交由组件回退到 `GradientCover`）。
 */
export function coverImageUrl(
	mainVisual?: WorkCoverMainVisual,
): string | undefined {
	if (!mainVisual?.src) return undefined
	if (
		typeof window === 'undefined' ||
		typeof window.novelive?.resourceUrl !== 'function'
	)
		return undefined
	const base = window.novelive.resourceUrl(mainVisual.src)
	return `${base}${base.includes('?') ? '&' : '?'}v=${encodeURIComponent(String(mainVisual.version))}`
}

/**
 * 作品封面：优先显示已生成的主视觉（带版本号 query 防缓存）；
 * 未生成、路径不可解析或图片加载失败时回退到 `GradientCover`。
 * `mainVisual.src` 或 `mainVisual.version` 变化时自动清除失败状态并重试加载。
 */
export function WorkCover({
	seed,
	mainVisual,
	title,
	author,
	compact,
	motif,
	gradient,
	className,
	imageClassName,
	testId = 'work-cover-image',
	surface,
}: WorkCoverProps) {
	const [failedUrl, setFailedUrl] = useState<string | null>(null)
	const coverUrl = coverImageUrl(mainVisual)
	const [previousUrl, setPreviousUrl] = useState(coverUrl)
	if (previousUrl !== coverUrl) {
		setPreviousUrl(coverUrl)
		setFailedUrl(null)
	}

	if (coverUrl && failedUrl !== coverUrl) {
		return (
			<img
				src={coverUrl}
				alt=""
				aria-hidden="true"
				className={
					imageClassName ? `${styles.image} ${imageClassName}` : styles.image
				}
				data-work-cover="image"
				data-cover-surface={surface}
				data-testid={testId}
				decoding="async"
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
