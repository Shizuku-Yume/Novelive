export type WorkCoverMainVisual = {
	src: string
	version: number
}

/**
 * 把主视觉缓存相对路径与版本号拼成 `novelive://cache/...?v=<version>` URL；
 * 缺失或宿主桥未注入时返回 undefined（交由组件回退到 `GradientCover`）。
 * 宿主桥访问（`window.novelive`）只允许出现在 kit 之外，本文件是它的唯一出口。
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

/** 各作品封面，供队列与通知这类只有作品编号的列表查用。 */
export async function workCovers(): Promise<Map<string, string | undefined>> {
	const { works } = await window.novelive.call('library.list', {}).promise
	return new Map(works.map((w) => [w.workId, coverImageUrl(w.mainVisual)]))
}
