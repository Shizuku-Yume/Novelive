import type { ComponentProps } from 'react'

/** 图片解码完再淡入；缓存里已有的直接显示，返回页面时不闪。 */
export function FadeImage({
	className,
	onLoad,
	onError,
	...props
}: ComponentProps<'img'>) {
	return (
		// biome-ignore lint/a11y/useAltText: alt 由调用处传入
		<img
			decoding="async"
			{...props}
			className={['fade-image', className].filter(Boolean).join(' ')}
			ref={(image) => {
				if (image && !image.complete) image.dataset.arriving = ''
			}}
			onLoad={(event) => {
				delete event.currentTarget.dataset.arriving
				onLoad?.(event)
			}}
			onError={(event) => {
				delete event.currentTarget.dataset.arriving
				onError?.(event)
			}}
		/>
	)
}
