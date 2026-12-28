import {
	ChartNoAxesCombined,
	ChevronRight,
	SlidersHorizontal,
	X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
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
	Drawer,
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
import { BookUsage } from './BookUsage'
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
type Metric = Exclude<
	keyof Report['totals'],
	| 'unreportedRequestCount'
	| 'missingCacheWriteRequestCount'
	| 'totalInputTokens'
>

function metricValue(counts: Report['totals'], metric: Metric) {
	return metric === 'inputTokens' ? counts.totalInputTokens : counts[metric]
}

type Point = {
	value: number
	requestCount: number
	unreportedRequestCount?: number
	missingCacheWriteRequestCount?: number
}

/** 这组请求全都没有返回 Token 数，不能当作 0。 */
function unreported(counts: Omit<Point, 'value'>, metric: Metric) {
	return (
		metric !== 'requestCount' &&
		metric !== 'imageCount' &&
		counts.requestCount > 0 &&
		(counts.unreportedRequestCount ?? 0) +
			(metric === 'cacheWriteTokens'
				? (counts.missingCacheWriteRequestCount ?? 0)
				: 0) ===
			counts.requestCount
	)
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
	const [params, setParams] = useSearchParams()
	const workId = params.get('workId') ?? ''
	const work = (id: string) =>
		setParams(id ? { workId: id } : {}, { replace: true })
	const [model, pick] = useState('')
	const [detail, setDetail] = useState<Group>()
	const ranges = [
		{ value: '7', label: t('近 7 天') },
		{ value: '14', label: t('近 14 天') },
		{ value: '30', label: t('近 30 天') },
		{ value: 'custom', label: t('自定义') },
	] as const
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
	const selected = works.find((entry) => entry.workId === workId)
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
		origin: t('来源'),
	}
	const origins: Record<string, string> = {
		production: t('作品制作'),
		chat: t('对话'),
		bulletin: t('制片主动播报'),
		story: t('故事互动'),
		style: t('画风库'),
		editor: t('手动编辑'),
		sample: t('编剧试写'),
	}
	const metrics = {
		requestCount: t('调用次数'),
		inputTokens: t('总输入 Token'),
		cacheReadTokens: t('其中缓存读取'),
		cacheWriteTokens: t('其中缓存写入'),
		outputTokens: t('输出 Token'),
		imageCount: t('图片'),
	}
	const names = Object.keys(metrics) as Metric[]
	const number = new Intl.NumberFormat(i18n.language)
	const pointLabel = (missing: boolean, count: number) => {
		if (missing) return t('未报告')
		return number.format(count)
	}
	const countLabel = (counts: Report['totals'], id: Metric) =>
		pointLabel(unreported(counts, id), metricValue(counts, id))
	const orderValue = (counts: Report['totals'], id: Metric) =>
		unreported(counts, id) ? -1 : metricValue(counts, id)
	const totalInput = result && metricValue(result.totals, 'inputTokens')
	const cacheShare =
		result && totalInput && !result.totals.missingCacheWriteRequestCount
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
		if (groupBy === 'origin')
			return g.groupKey ? origins[g.groupKey] : t('来源未记录')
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
			if (bucket.missingCacheWriteRequestCount)
				point.missingCacheWriteRequestCount =
					(point.missingCacheWriteRequestCount ?? 0) +
					bucket.missingCacheWriteRequestCount
			if (bucket.unreportedRequestCount)
				point.unreportedRequestCount =
					(point.unreportedRequestCount ?? 0) + bucket.unreportedRequestCount
		}
	}
	// 第六色同时表示合并的「其他」；表头排序不改变系列与用色的对应关系。
	const colors = new Map(rows.map((row, i) => [row, Math.min(i + 1, 6)]))
	const error = index.error ?? data.error ?? titles.error
	function openGroup(row: Group) {
		if (groupBy === 'work' && row.groupKey) {
			work(row.groupKey)
			group('chapter')
		} else setDetail(row)
	}
	return (
		<StandardPage
			title={t('用量')}
			testId="usage"
			actions={
				<>
					<SegmentedTabs value={range} onChange={setRange} items={ranges} />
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
				{selected && (
					<BookUsage workId={selected.workId} title={selected.title} />
				)}
				{error != null ? (
					<ErrorNotice error={{ message: humanizeError(error).message }} />
				) : !valid ? null : !result ? (
					<Skeleton />
				) : (
					<>
						<div className={s.controls}>
							{selected && (
								<div className={s.tools}>
									<h2>
										{custom
											? `${start} – ${end}`
											: ranges.find((item) => item.value === range)?.label}
									</h2>
									{model && (
										<span className={`${s.note} ${s.filterLabel}`}>
											{model}
										</span>
									)}
								</div>
							)}
							<KpiGrid
								testId="usage-kpis"
								className={s.metrics}
								selection={{
									label: t('图表指标'),
									value: metric,
									onChange: setMetric,
								}}
								items={names.map((id) => ({
									id,
									label: metrics[id],
									value: countLabel(result.totals, id),
									detail:
										id === 'cacheReadTokens' && cacheShare
											? t('占总输入 {{value}}', { value: cacheShare })
											: id === 'inputTokens' && !unreported(result.totals, id)
												? t('普通输入 {{value}}', {
														value: number.format(result.totals.inputTokens),
													})
												: undefined,
								}))}
							/>
							{result.totals.missingCacheWriteRequestCount && (
								<StatusWord>
									{t(
										'有 {{count}} 次请求未记录缓存写入。总输入和缓存写入只统计已知部分。',
										{
											count: result.totals.missingCacheWriteRequestCount,
										},
									)}
								</StatusWord>
							)}
							{result.totals.unreportedRequestCount && (
								<StatusWord>
									{t('有 {{count}} 次请求没有返回 Token 数。', {
										count: result.totals.unreportedRequestCount,
									})}
								</StatusWord>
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
										valueLabels:
											result.totals.unreportedRequestCount ||
											result.totals.missingCacheWriteRequestCount
												? points.map((point) =>
														pointLabel(unreported(point, metric), point.value),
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
									onRowClick={openGroup}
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
													<ChevronRight
														aria-hidden="true"
														size={14}
														strokeWidth={1.8}
													/>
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
						<Drawer
							open={!!detail}
							testId="usage-requests"
							title={t('请求明细')}
							subtitle={detail && label(detail)}
							onClose={() => setDetail(undefined)}
						>
							{detail && (
								<Requests
									records={result.records}
									group={detail}
									groupBy={groupBy}
									origins={origins}
								/>
							)}
						</Drawer>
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

function Requests({
	records,
	group,
	groupBy,
	origins,
}: {
	records: Report['records']
	group: Group
	groupBy: GroupBy
	origins: Record<string, string>
}) {
	const { t, i18n } = useTranslation('usage')
	const [limit, setLimit] = useState(30)
	const list = useRef<HTMLElement>(null)
	useEffect(() => {
		const trigger = document.activeElement
		const dialog = list.current?.closest<HTMLElement>('[role="dialog"]')
		function cycle(event: KeyboardEvent) {
			if (event.key !== 'Tab' || !dialog) return
			const controls = dialog.querySelectorAll<HTMLElement>(
				'button:not(:disabled), [tabindex="0"]',
			)
			const first = controls[0]
			const last = controls[controls.length - 1]
			if (event.target === list.current) {
				event.preventDefault()
				const next = event.shiftKey ? first : last
				next.focus()
			} else if (event.target === (event.shiftKey ? first : last)) {
				event.preventDefault()
				const next = event.shiftKey ? last : first
				next.focus()
			}
		}
		dialog?.addEventListener('keydown', cycle)
		list.current?.focus()
		return () => {
			dialog?.removeEventListener('keydown', cycle)
			if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true })
		}
	}, [])
	const requests = useMemo(
		() =>
			records.filter(({ usage }) => {
				if (groupBy === 'chapter')
					return (
						usage.link?.workId === group.workId &&
						usage.chapterId === group.groupKey
					)
				if (groupBy === 'work') return !usage.link
				return usage[groupBy] === group.groupKey
			}),
		[records, group, groupBy],
	)
	const date = new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'short',
		timeStyle: 'medium',
	})
	const number = new Intl.NumberFormat(i18n.language)
	return (
		<section
			ref={list}
			tabIndex={-1}
			aria-label={t('请求明细')}
			className={s.requests}
		>
			{requests.slice(0, limit).map(({ usage: u, id }) => (
				<article key={JSON.stringify([u.link, id])} className={s.request}>
					<div className={s.note}>
						{date.format(u.at)} ·{' '}
						{u.origin ? origins[u.origin] : t('来源未记录')} ·{' '}
						{CREW_ROLE_META[u.role].label}
					</div>
					<strong>
						{u.provider &&
						u.connection &&
						u.connection.indexOf(' / ') !== u.connection.lastIndexOf(' / ')
							? u.connection
							: u.provider || t('供应商未记录')}{' '}
						· {u.model}
					</strong>
					{u.kind === 'image' && (
						<div>
							{t('图片')}{' '}
							{u.unreported ? t('未报告') : number.format(u.imageCount)}
						</div>
					)}
					{u.unreported && u.kind === 'text' && (
						<StatusWord>{t('未报告')}</StatusWord>
					)}
					{!u.unreported &&
					(u.kind === 'text' ||
						u.inputTokens ||
						u.outputTokens ||
						u.cacheReadTokens ||
						u.cacheWriteTokens) ? (
						<>
							<div>
								{t('普通输入 {{value}}', {
									value: number.format(u.inputTokens),
								})}{' '}
								· {t('输出 Token')} {number.format(u.outputTokens)}
							</div>
							<div className={s.note}>
								{t('缓存读取')} {number.format(u.cacheReadTokens)} ·{' '}
								{t('缓存写入')}{' '}
								{u.cacheWriteTokens === null
									? t('未报告')
									: number.format(u.cacheWriteTokens)}
							</div>
						</>
					) : null}
				</article>
			))}
			{requests.length > limit && (
				<Button
					onClick={() => {
						if (requests.length <= limit + 30)
							list.current?.focus({ preventScroll: true })
						setLimit(limit + 30)
					}}
				>
					{t('加载更多')}
				</Button>
			)}
		</section>
	)
}
