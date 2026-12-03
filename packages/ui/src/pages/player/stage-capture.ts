/**
 * 舞台截图范围换算：getBoundingClientRect 的亚像素边界换成宿主
 * capturePage 的整数物理像素范围。宿主持有内容尺寸的硬校验
 * （x+width / y+height 超出即拒），圆整方向错了就会超界——
 * Math.ceil(x) + Math.floor(width) 在 x 与 width 都是亚像素时
 * 合起来能比内容宽多出一整个物理像素，存档随之无声失败。
 *
 * 规则：左/上边向下取整（floor），宽度取「右边缘 floor − 起点」，
 * 再按视口尺寸（innerWidth/innerHeight，本身就是整数 CSS 像素）
 * 收钳——舞台 inset: 0 贴满视口，float 噪声最多把右边缘量偏
 * 几 ulp，钳到视口后 x+width 绝不越过内容尺寸；整数对齐的
 * 960×540 舞台依旧截出完整的 960×540，一像素不丢。
 */
export type StageCaptureRect = {
	x: number
	y: number
	width: number
	height: number
}

export function stageCaptureRect(
	bounds: { x: number; y: number; width: number; height: number },
	viewport: { width: number; height: number },
): StageCaptureRect {
	const clip = (start: number, size: number, limit: number) => {
		const edge = Math.min(Math.floor(start + size), limit)
		const origin = Math.min(Math.max(0, Math.floor(start)), limit)
		return { origin, size: Math.max(0, edge - origin) }
	}
	const horizontal = clip(bounds.x, bounds.width, viewport.width)
	const vertical = clip(bounds.y, bounds.height, viewport.height)
	return {
		x: horizontal.origin,
		y: vertical.origin,
		width: horizontal.size,
		height: vertical.size,
	}
}
