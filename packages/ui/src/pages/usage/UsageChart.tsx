import {
	type CSSProperties,
	type ReactNode,
	useLayoutEffect,
	useRef,
} from 'react'
import { createPortal } from 'react-dom'
import { scoped } from '../../i18n'
import { formatAxisLabel, formatPeriodDisplay } from './date-format'
import styles from './UsagePage.module.css'
import type { Granularity, UsageTotals } from './usage-data'

const t = scoped('usage')

export interface BarTip {
	/** 悬停/聚焦柱条的 key，用于 aria-describedby 与激活高亮 */
	day: string
	/** 锚点柱条元素：定位随滚动/缩放重算 */
	anchor: HTMLElement
	/** 点击柱条可把提示卡钉住（aria-pressed），再点或 Escape 收起 */
	pinned: boolean
	content: ReactNode
}

/** 图表玻璃提示卡：createPortal 挂到 body。
    外层定位壳只做 fixed 定位与水平 clamp（translate(-50%, -100%) 向上抬起），
    内层气泡负责 fade-up 入场动画 —— 二者严格分离（DESIGN.md）。 */
function BarTooltip({ tip, id }: { tip: BarTip; id: string }) {
	const shellRef = useRef<HTMLSpanElement>(null)

	useLayoutEffect(() => {
		const shell = shellRef.current
		if (!shell) return
		const place = () => {
			const rect = tip.anchor.getBoundingClientRect()
			const half = shell.offsetWidth / 2
			const center = rect.left + rect.width / 2
			const minX = 12 + half
			const maxX = window.innerWidth - 12 - half
			shell.style.left = `${
				minX > maxX
					? window.innerWidth / 2
					: Math.max(minX, Math.min(maxX, center))
			}px`
			shell.style.top = `${rect.top - 8}px`
		}
		place()
		window.addEventListener('resize', place)
		window.addEventListener('scroll', place, true)
		return () => {
			window.removeEventListener('resize', place)
			window.removeEventListener('scroll', place, true)
		}
	}, [tip])

	return createPortal(
		<span ref={shellRef} className={styles.tipShell}>
			<span className={styles.tipCard} role="tooltip" id={id}>
				{tip.content}
			</span>
		</span>,
		document.body,
	)
}

type PeriodRow = { period: string } & UsageTotals

/** 各天/各月调用量柱状图：柱条可悬停、聚焦、点击钉住提示卡 */
export function UsageChart({
	granularity,
	perPeriod,
	tip,
	onShowTip,
	onHideTip,
	onTogglePin,
	tooltipId,
}: {
	granularity: Granularity
	perPeriod: PeriodRow[]
	tip: BarTip | null
	onShowTip(day: string, dayTotals: UsageTotals, target: HTMLElement): void
	onHideTip(day: string): void
	onTogglePin(day: string, dayTotals: UsageTotals, target: HTMLElement): void
	tooltipId: string
}) {
	const labelEvery = Math.ceil(perPeriod.length / 16)
	const maxDay = Math.max(1, ...perPeriod.map(({ calls }) => calls))
	return (
		<>
			<div className={styles.chart}>
				{perPeriod.map((dayRow, index) => {
					const active = tip?.day === dayRow.period
					const pinned = active && tip.pinned
					const isMax = dayRow.calls === maxDay && dayRow.calls > 0
					return (
						<button
							key={dayRow.period}
							type="button"
							className={
								active ? `${styles.bar} ${styles.barActive}` : styles.bar
							}
							aria-pressed={pinned}
							aria-label={t(
								'{{day}}：{{calls}} 次 · 输入 {{input}} / 输出 {{output}} · {{images}} 张图片',
								{
									day: formatPeriodDisplay(dayRow.period, granularity),
									calls: dayRow.calls,
									input: dayRow.input,
									output: dayRow.output,
									images: dayRow.images,
								},
							)}
							aria-describedby={active ? tooltipId : undefined}
							onMouseEnter={(event) =>
								onShowTip(dayRow.period, dayRow, event.currentTarget)
							}
							onMouseLeave={() => onHideTip(dayRow.period)}
							onFocus={(event) =>
								onShowTip(dayRow.period, dayRow, event.currentTarget)
							}
							onBlur={() => onHideTip(dayRow.period)}
							onClick={(event) =>
								onTogglePin(dayRow.period, dayRow, event.currentTarget)
							}
						>
							{isMax ? (
								<span className={styles.barPeak}>{dayRow.calls}</span>
							) : null}
							<span className={styles.barTrack}>
								<span
									className={
										active
											? `${styles.barFill} ${styles.barFillActive}`
											: styles.barFill
									}
									style={
										{
											'--bar-scale': dayRow.calls / maxDay,
										} as CSSProperties
									}
								/>
							</span>
							{index % labelEvery === 0 ? (
								<time className={styles.barTime} dateTime={dayRow.period}>
									{formatAxisLabel(dayRow.period, granularity)}
								</time>
							) : null}
						</button>
					)
				})}
			</div>
			{tip ? <BarTooltip tip={tip} id={tooltipId} /> : null}
		</>
	)
}
