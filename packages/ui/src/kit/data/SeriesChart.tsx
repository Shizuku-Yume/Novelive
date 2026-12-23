import {
	type CSSProperties,
	type KeyboardEvent,
	type ReactNode,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { i18n, scoped } from '../../i18n'
import styles from './SeriesChart.module.css'

const t = scoped('kit')

export interface ChartSeries {
	readonly id: string
	readonly label: string
	readonly values: readonly number[]
	/** 可选桶位读数：同时用于浮层和键盘可访问名称，不改变绘图值。 */
	readonly valueLabels?: readonly (string | undefined)[]
}

export interface SeriesChartProps {
	/** 桶位标签（x 轴），与每条 series.values 对齐 */
	labels: readonly string[]
	series: readonly ChartSeries[]
	kind?: 'bar' | 'stacked-bar' | 'line'
	valueFormatter?: (value: number) => string
	ariaLabel?: string
	emptyText?: ReactNode
	className?: string
	testId?: string
}

// SVG 和桶位按钮共用整张 300px 图框：24px 内距、顶部图例、左侧数轴。
const PAD_TOP = 24 + 20 + 24 + 8
const PAD_RIGHT = 24
const PAD_BOTTOM = 24 + 32
const PAD_LEFT = 24 + 64
const TICKS = 4

/** 0..max 的四等分「好看刻度」：单位取 10 的幂，上限进位到最近整刻度 */
function niceCeil(max: number): number {
	const raw = Math.max(max, 1) / TICKS
	const unit = 10 ** Math.floor(Math.log10(Math.max(1, raw)))
	return Math.ceil(raw / unit) * unit * TICKS
}

/**
 * 多系列用量图表（全宽 × --chart-h）：分组/堆叠柱状与折线，
 * 系列色严格映射 --c1..--c6（index % 6）。悬停预览桶位读数、点击/键盘聚焦钉住。
 */
export function SeriesChart({
	labels,
	series,
	kind = 'bar',
	valueFormatter,
	ariaLabel,
	emptyText,
	className,
	testId,
}: SeriesChartProps) {
	const frameRef = useRef<HTMLDivElement>(null)
	const [plot, setPlot] = useState<{ w: number; h: number } | null>(null)
	const [hover, setHover] = useState<string | null>(null)
	const [pinned, setPinned] = useState<string | null>(null)

	const format = useMemo(
		() => valueFormatter ?? ((value: number) => value.toLocaleString()),
		[valueFormatter],
	)

	useLayoutEffect(() => {
		const el = frameRef.current
		if (!el) return
		const update = () => setPlot({ w: el.clientWidth, h: el.clientHeight })
		update()
		const observer = new ResizeObserver(update)
		observer.observe(el)
		return () => observer.disconnect()
	}, [])

	// 桶位键：同名标签按出现顺序消歧，保持 React key 来自数据而非数组下标
	const buckets = useMemo(() => {
		const seen = new Map<string, number>()
		return labels.map((label) => {
			const n = seen.get(label) ?? 0
			seen.set(label, n + 1)
			return { id: n === 0 ? label : `${label}#${n}`, label }
		})
	}, [labels])

	const empty = buckets.length === 0 || series.length === 0
	const activeId = pinned ?? hover
	const activeIndex = buckets.findIndex((b) => b.id === activeId)

	const amount = (s: ChartSeries) =>
		s.valueLabels?.[activeIndex] ?? format(s.values[activeIndex] ?? 0)
	const readout =
		activeIndex < 0
			? ' '
			: t('{{label}}：{{detail}}', {
					label: labels[activeIndex],
					// 没有数的系列不列；全都没有时只写 0。
					detail:
						series
							.filter((s) => amount(s) !== format(0))
							.map((s) => `${s.label} ${amount(s)}`)
							.join(' · ') || format(0),
				})

	const chart = useMemo(() => {
		if (empty || !plot) return null
		const innerW = Math.max(0, plot.w - PAD_LEFT - PAD_RIGHT)
		const innerH = Math.max(0, plot.h - PAD_TOP - PAD_BOTTOM)
		const n = buckets.length
		const sCount = series.length
		const groupW = innerW / n
		const peak =
			kind === 'stacked-bar'
				? Math.max(
						1,
						...buckets.map((_, i) =>
							series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0),
						),
					)
				: Math.max(
						1,
						...series.flatMap((s) => buckets.map((_, i) => s.values[i] ?? 0)),
					)
		const max = niceCeil(peak)
		const y = (value: number) => PAD_TOP + innerH - (value / max) * innerH
		const x = (i: number) => PAD_LEFT + i * groupW

		const compact = new Intl.NumberFormat(i18n.language, {
			notation: 'compact',
			maximumFractionDigits: 1,
		})
		const gridlines = Array.from({ length: TICKS + 1 }, (_, t) => {
			const value = (max / TICKS) * t
			const gy = y(value)
			return (
				<g key={value}>
					<line
						className={styles.gridline}
						x1={PAD_LEFT}
						x2={plot.w - PAD_RIGHT}
						y1={gy}
						y2={gy}
					/>
					<text
						className={styles.tick}
						x={PAD_LEFT - 12}
						y={gy + 4}
						textAnchor="end"
					>
						{value >= 10000 ? compact.format(value) : format(value)}
					</text>
				</g>
			)
		})

		const labelStep = Math.max(1, Math.ceil(n / Math.floor(innerW / 56)))
		const xLabels = buckets.map((b, i) =>
			i % labelStep === 0 ? (
				<text
					key={b.id}
					className={styles.tick}
					x={x(i) + groupW / 2}
					y={plot.h - PAD_BOTTOM + 20}
					textAnchor="middle"
				>
					{b.label}
				</text>
			) : null,
		)

		const cls = (i: number) =>
			[styles.s0, styles.s1, styles.s2, styles.s3, styles.s4, styles.s5][i % 6]

		let marks: ReactNode = null
		if (kind === 'bar') {
			const band = groupW * 0.72
			const barW = band / sCount
			const gap = barW >= 8 ? 1 : 0
			marks = buckets.map((b, i) => (
				<g key={b.id}>
					{series.map((s, j) => {
						const v = s.values[i] ?? 0
						const top = y(v)
						return (
							<rect
								key={s.id}
								className={cls(j)}
								x={x(i) + (groupW - band) / 2 + j * barW}
								y={top}
								width={Math.max(0, barW - gap)}
								height={innerH + PAD_TOP - top}
								rx={2}
							/>
						)
					})}
				</g>
			))
		} else if (kind === 'stacked-bar') {
			const barW = Math.min(groupW * 0.58, 68)
			marks = buckets.map((b, i) => {
				const crown = series.findLastIndex((s) => s.values[i] > 0)
				let acc = 0
				return (
					<g key={b.id}>
						{series.map((s, j) => {
							const v = s.values[i] ?? 0
							const top = y(acc + v)
							const bottom = y(acc)
							acc += v
							return (
								<rect
									key={s.id}
									className={
										j === crown ? [cls(j), styles.crown].join(' ') : cls(j)
									}
									x={x(i) + (groupW - barW) / 2}
									y={top}
									width={barW}
									height={bottom - top}
								/>
							)
						})}
					</g>
				)
			})
		} else {
			marks = series.map((s, j) => {
				const points = buckets
					.map((_, i) => `${x(i) + groupW / 2},${y(s.values[i] ?? 0)}`)
					.join(' ')
				return (
					<g key={s.id}>
						<polyline
							className={`${cls(j)} ${styles.linePath}`}
							points={points}
						/>
						{buckets.map((b, i) => (
							<circle
								key={b.id}
								className={cls(j)}
								cx={x(i) + groupW / 2}
								cy={y(s.values[i] ?? 0)}
								r={3}
							/>
						))}
					</g>
				)
			})
		}

		return { gridlines, xLabels, marks, groupW, innerH }
	}, [empty, plot, buckets, series, kind, format])

	const togglePin = (id: string) => setPinned((cur) => (cur === id ? null : id))
	const onHitKey = (event: KeyboardEvent) => {
		if (event.key === 'Escape') setPinned(null)
	}

	return (
		<div
			className={[styles.chart, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.head}>
				{series.length ? (
					<ul className={styles.legend}>
						{series.map((s, i) => (
							<li key={s.id} className={styles.legendItem}>
								<span
									className={styles.swatch}
									data-c={(i % 6) + 1}
									aria-hidden="true"
								/>
								<span className={styles.legendLabel} title={s.label}>
									{s.label}
								</span>
							</li>
						))}
					</ul>
				) : (
					<span />
				)}
				<div
					className={`tabular-nums ${styles.readout}`}
					aria-live="polite"
					data-multiple={(activeIndex >= 0 && series.length > 1) || undefined}
				>
					{readout}
				</div>
			</div>
			{empty ? (
				<div className={styles.empty}>{emptyText ?? '—'}</div>
			) : (
				<div
					ref={frameRef}
					className={styles.frame}
					style={
						{
							'--pad-top': `${PAD_TOP}px`,
							'--hit-h': chart ? `${chart.innerH}px` : '0px',
						} as CSSProperties
					}
				>
					{plot && chart ? (
						<>
							<svg
								className={styles.svg}
								viewBox={`0 0 ${plot.w} ${plot.h}`}
								width={plot.w}
								height={plot.h}
								role="img"
								aria-label={ariaLabel}
								focusable="false"
							>
								{chart.gridlines}
								{chart.xLabels}
								{chart.marks}
							</svg>
							{buckets.map((b, i) => (
								<button
									key={b.id}
									type="button"
									className={styles.hit}
									style={
										{
											'--hx': `${PAD_LEFT + i * chart.groupW}px`,
											'--hw': `${chart.groupW}px`,
										} as CSSProperties
									}
									data-active={b.id === activeId || undefined}
									aria-pressed={pinned === b.id}
									aria-label={`${b.label} ${series
										.map(
											(s) =>
												`${s.label} ${s.valueLabels?.[i] ?? format(s.values[i] ?? 0)}`,
										)
										.join(', ')}`}
									onClick={() => togglePin(b.id)}
									onKeyDown={onHitKey}
									onFocus={() => setHover(b.id)}
									onBlur={() => setHover(null)}
									onMouseEnter={() => setHover(b.id)}
									onMouseLeave={() => setHover(null)}
								/>
							))}
						</>
					) : null}
				</div>
			)}
		</div>
	)
}
