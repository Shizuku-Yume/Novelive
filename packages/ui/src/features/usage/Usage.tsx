import {
	ChartNoAxesCombined,
	ChevronRight,
	SlidersHorizontal,
	X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
	formatUnreadableProjectReason,
	humanizeError,
} from '../../format/errors'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import {
	Button,
	CompactSelect,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	DataTable,
	EmptyState,
	ErrorNotice,
	IconButton,
	KpiGrid,
	SegmentedTabs,
	SeriesChart,
	Skeleton,
	StandardPage,
	StatusWord,
	TextInput,
} from '../../kit'
import {
	chapters,
	type Filter,
	type Group,
	onRecorded,
	projectIndex,
	type Report,
	report,
} from './api'
import s from './Usage.module.css'

function Label() {
	const { t } = useTranslation('usage')
	return <>{t('用量')}</>
}
export const usageRoute = {
	path: '/usage',
	nav: { path: '/usage', icon: ChartNoAxesCombined, label: <Label /> },
	Component: Usage,
} as const

const key = (g: Group) => JSON.stringify([g.workId, g.groupKey])
function dateKey(offset: number) {
	const date = new Date()
	date.setDate(date.getDate() + offset)
	return [
		date.getFullYear(),
		String(date.getMonth() + 1).padStart(2, '0'),
		String(date.getDate()).padStart(2, '0'),
	].join('-')
}
function midnight(day: string, after = false) {
	const date = new Date(day + 'T00:00:00')
	if (after) date.setDate(date.getDate() + 1)
	return date.getTime()
}
type GroupBy = NonNullable<Filter['groupBy']>
type Metric = Exclude<keyof Report['totals'], 'unreportedRequestCount'>

function metricValue(counts: Report['totals'], metric: Metric) {
	return metric === 'inputTokens'
		? counts.inputTokens + counts.cacheReadTokens
		: counts[metric]
}

type Point = {
	value: number
	requestCount: number
	unreportedRequestCount?: number
}

function tokenStatus(
	counts: Pick<Point, 'requestCount' | 'unreportedRequestCount'>,
	metric: Metric,
) {
	if (
		metric === 'requestCount' ||
		metric === 'imageCount' ||
		!counts.unreportedRequestCount
	)
		return 'reported'
	return counts.unreportedRequestCount === counts.requestCount
		? 'unreported'
		: 'partial'
}

function Usage({ go }: { go: (path: string) => void }) {
	const { t, i18n } = useTranslation('usage')
	const [range, setRange] = useState<'7' | '14' | '30' | 'custom'>('7')
	const [start, setStart] = useState(() => dateKey(-6))
	const [end, setEnd] = useState(() => dateKey(0))
	const [interval, setInterval] =
		useState<NonNullable<Filter['interval']>>('day')
	const [groupBy, group] = useState<GroupBy>('work')
	const [metric, setMetric] = useState<Metric>('requestCount')
	const [filters, show] = useState(false)
	const [workId, work] = useState('')
	const [model, pick] = useState('')
	const custom = range === 'custom'
	const since = midnight(custom ? start : dateKey(1 - Number(range)))
	const until = midnight(custom ? end : dateKey(0), true)
	const valid =
		since >= 0 && since < until && until <= midnight(dateKey(0), true)
	const filter = {
		since,
		until,
		interval,
		groupBy,
		workId: workId || undefined,
		model: model || undefined,
	}
	const index = useCachedQuery('usage:index', projectIndex)
	const data = useCachedQuery(
		valid ? 'usage:' + JSON.stringify(filter) : null,
		() => report(filter),
	)
	const { data: result } = data
	const works = index.data?.works ?? []
	const ids =
		groupBy === 'chapter'
			? Array.from(
					new Set(
						result?.groups.flatMap((g) =>
							g.workId && works.some((w) => w.workId === g.workId)
								? [g.workId]
								: [],
						),
					),
				)
			: []
	const titles = useCachedQuery(
		ids.length ? 'usage:chapters:' + ids.join(',') : null,
		async () =>
			new Map(
				await Promise.all(
					ids.map(async (id) => [id, await chapters(id)] as const),
				),
			),
	)
	useEffect(
		() =>
			onRecorded(() => {
				void index.mutate()
				void data.mutate()
				void titles.mutate()
			}),
		[index.mutate, data.mutate, titles.mutate],
	)
	const labels = {
		work: t('作品'),
		chapter: t('章节'),
		model: t('模型'),
		role: t('职务'),
	}
	const metrics = {
		requestCount: t('调用次数'),
		inputTokens: t('总输入 Token'),
		cacheReadTokens: t('其中缓存读取'),
		outputTokens: t('输出 Token'),
		imageCount: t('图片'),
	}
	const names = Object.keys(metrics) as Metric[]
	const number = new Intl.NumberFormat(i18n.language)
	const pointLabel = (
		status: ReturnType<typeof tokenStatus>,
		count: number,
	) => {
		if (status === 'unreported') return t('未报告')
		const value = number.format(count)
		return status === 'partial' ? t('{{value}}（有未报告）', { value }) : value
	}
	const countLabel = (counts: Report['totals'], id: Metric) =>
		pointLabel(tokenStatus(counts, id), metricValue(counts, id))
	const orderValue = (counts: Report['totals'], id: Metric) =>
		tokenStatus(counts, id) === 'unreported' ? -1 : metricValue(counts, id)
	const totalInput = result && metricValue(result.totals, 'inputTokens')
	const cacheShare =
		result && totalInput && !result.totals.unreportedRequestCount
			? (result.totals.cacheReadTokens / totalInput).toLocaleString(
					i18n.language,
					{
						style: 'percent',
						maximumFractionDigits: 1,
					},
				)
			: undefined
	const date = new Intl.DateTimeFormat(
		i18n.language,
		interval === 'month'
			? { year: 'numeric', month: 'numeric' }
			: { month: 'numeric', day: 'numeric' },
	)
	const title = (id?: string | null) =>
		works.find((w) => w.workId === id)?.title ?? t('独立请求')
	function label(g: Group) {
		if (groupBy === 'work') return title(g.groupKey)
		if (groupBy === 'model') return g.groupKey ?? t('未指定')
		if (groupBy === 'role') {
			const role = CREW_ROLE_IDS.find((r) => r === g.groupKey)
			return role ? CREW_ROLE_META[role].label : t('未指定')
		}
		const chapter =
			g.groupKey === null
				? t('跨章')
				: (titles.data?.get(g.workId ?? '')?.get(g.groupKey) ?? t('未命名章'))
		return workId ? chapter : title(g.workId) + ' · ' + chapter
	}
	const rows = [...(result?.groups ?? [])].sort(
		(a, b) => orderValue(b, metric) - orderValue(a, metric),
	)
	// Creator omits periods without requests. Keep them on the calendar axis,
	// using local dates to preserve DST and partial weeks/months.
	const times: number[] = []
	if (valid && rows.length) {
		const cursor = new Date(since)
		while (cursor.getTime() < until) {
			times.push(cursor.getTime())
			if (interval === 'month') cursor.setMonth(cursor.getMonth() + 1, 1)
			else
				cursor.setDate(
					cursor.getDate() +
						(interval === 'week' ? 7 - ((cursor.getDay() + 6) % 7) : 1),
				)
		}
	}
	const byDate = new Map(times.map((time, i) => [time, i]))
	const emptyPoints = () =>
		times.map<Point>(() => ({ value: 0, requestCount: 0 }))
	const chart = rows
		.slice(0, rows.length > 6 ? 5 : 6)
		.map((r) => ({ id: key(r), label: label(r), points: emptyPoints() }))
	if (rows.length > 6)
		chart.push({ id: 'other', label: t('其他'), points: emptyPoints() })
	for (const bucket of result?.buckets ?? []) {
		const series = chart.find((c) => c.id === key(bucket)) ?? chart[5]
		const i = byDate.get(bucket.since)
		if (series && i !== undefined) {
			const point = series.points[i]
			point.value += metricValue(bucket, metric)
			point.requestCount += bucket.requestCount
			if (bucket.unreportedRequestCount)
				point.unreportedRequestCount =
					(point.unreportedRequestCount ?? 0) + bucket.unreportedRequestCount
		}
	}
	// 第六色同时表示合并的「其他」；表头排序不改变系列与用色的对应关系。
	const colors = new Map(rows.map((row, i) => [row, Math.min(i + 1, 6)]))
	const error = index.error ?? data.error ?? titles.error
	return (
		<StandardPage
			title={t('用量')}
			testId="usage"
			actions={
				<>
					<SegmentedTabs
						value={range}
						onChange={setRange}
						items={[
							{ value: '7', label: t('近 7 天') },
							{ value: '14', label: t('近 14 天') },
							{ value: '30', label: t('近 30 天') },
							{ value: 'custom', label: t('自定义') },
						]}
					/>
					<IconButton
						icon={SlidersHorizontal}
						label={t('筛选用量')}
						aria-expanded={filters}
						onClick={() => show(!filters)}
					/>
				</>
			}
		>
			<div className={s.body}>
				{custom && (
					<div className={s.tools}>
						<div className={s.choice}>
							<TextInput
								type="date"
								aria-label={t('开始日期')}
								value={start}
								min="1970-01-01"
								max={dateKey(0)}
								onChange={setStart}
							/>
							<TextInput
								type="date"
								aria-label={t('结束日期')}
								value={end}
								max={dateKey(0)}
								onChange={setEnd}
							/>
						</div>
						{!valid && (
							<StatusWord tone="danger">
								{t('请填写日期，结束日期不能早于开始日期。')}
							</StatusWord>
						)}
					</div>
				)}
				{filters && (
					<div className={s.tools}>
						<CompactSelect
							aria-label={t('筛选作品')}
							value={workId}
							onChange={work}
							options={[
								{ value: '', label: t('全部作品') },
								...works.map((w) => ({ value: w.workId, label: w.title })),
							]}
						/>
						<CompactSelect
							aria-label={t('筛选模型')}
							value={model}
							onChange={pick}
							options={[
								{ value: '', label: t('全部模型') },
								...(index.data?.models ?? []).map((m) => ({
									value: m,
									label: m,
								})),
							]}
						/>
					</div>
				)}
				{error != null ? (
					<ErrorNotice error={{ message: humanizeError(error).message }} />
				) : !valid ? null : !result ? (
					<Skeleton />
				) : (
					<>
						<div className={s.controls}>
							<KpiGrid
								testId="usage-kpis"
								selection={{
									label: t('图表指标'),
									value: metric,
									onChange: setMetric,
								}}
								items={names.map((id) => ({
									id,
									label:
										id === 'cacheReadTokens' && cacheShare
											? `${metrics[id]} · ${cacheShare}`
											: metrics[id],
									value:
										tokenStatus(result.totals, id) === 'unreported'
											? t('未报告')
											: number.format(metricValue(result.totals, id)),
									detail:
										tokenStatus(result.totals, id) === 'partial'
											? t('有未报告')
											: undefined,
								}))}
							/>
							{result.totals.unreportedRequestCount && (
								<StatusWord>{t('未报告的请求仍计入调用次数。')}</StatusWord>
							)}
							<div className={s.tools}>
								<h2>{metrics[metric]}</h2>
								{workId && (
									<Button
										size="sm"
										variant="ghost"
										icon={X}
										onClick={() => {
											work('')
											group('work')
										}}
									>
										<span className={s.filterLabel}>{title(workId)}</span>
									</Button>
								)}
								{model && (
									<Button
										size="sm"
										variant="ghost"
										icon={X}
										onClick={() => pick('')}
									>
										<span className={s.filterLabel}>{model}</span>
									</Button>
								)}
								<SegmentedTabs
									value={interval}
									onChange={setInterval}
									items={[
										{ value: 'day', label: t('按日') },
										{ value: 'week', label: t('按周') },
										{ value: 'month', label: t('按月') },
									]}
								/>
								<SegmentedTabs
									value={groupBy}
									onChange={group}
									items={(Object.keys(labels) as GroupBy[]).map((value) => ({
										value,
										label: labels[value],
									}))}
								/>
							</div>
						</div>
						{rows.length ? (
							<>
								<SeriesChart
									testId="usage-chart"
									ariaLabel={metrics[metric]}
									labels={times.map((time) => date.format(time))}
									series={chart.map(({ id, label, points }) => ({
										id,
										label,
										values: points.map(({ value }) => value),
										valueLabels: result.totals.unreportedRequestCount
											? points.map((point) =>
													pointLabel(tokenStatus(point, metric), point.value),
												)
											: undefined,
									}))}
									kind="stacked-bar"
									valueFormatter={number.format}
								/>
								<DataTable
									key={groupBy}
									testId="usage-detail"
									getRowId={key}
									rows={rows}
									onRowClick={
										groupBy === 'work'
											? (g) => {
													if (g.groupKey) {
														work(g.groupKey)
														group('chapter')
													}
												}
											: undefined
									}
									columns={[
										{
											id: 'dimension',
											header: labels[groupBy],
											render: (row) => (
												<span className={s.dimension}>
													<span
														aria-hidden="true"
														className={s.swatch}
														data-c={colors.get(row)}
													/>
													{label(row)}
													{groupBy === 'work' && row.groupKey && (
														<ChevronRight
															aria-hidden="true"
															size={14}
															strokeWidth={1.8}
														/>
													)}
												</span>
											),
											sortValue: label,
											sortable: true,
										},
										...names.map((id) => ({
											id,
											header: metrics[id],
											numeric: true,
											sortable: true,
											sortValue: (row: Group) => orderValue(row, id),
											align: 'end' as const,
											render: (row: Group) =>
												id === metric ? (
													<strong>{countLabel(row, id)}</strong>
												) : (
													countLabel(row, id)
												),
										})),
									]}
								/>
							</>
						) : (
							<EmptyState
								icon={ChartNoAxesCombined}
								title={t('所选范围没有请求记录')}
								text={t('调整筛选条件，或在制作后回来查看。')}
								actions={
									<Button onClick={() => go('/')}>{t('前往书库')}</Button>
								}
							/>
						)}
						{result.unreadableProjects.map((p) => (
							<p className={s.note} key={p.projectId}>
								{p.title ?? t('未命名工程')} ·{' '}
								{formatUnreadableProjectReason(p.reason)}
							</p>
						))}
					</>
				)}
			</div>
		</StandardPage>
	)
}
