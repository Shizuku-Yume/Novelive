import {
	type CommandOutput,
	usageRecordedEvent,
} from '@novelive/creator/contract'
import { Activity, BarChart3, FileText, Image } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import { Card } from '../../components/Card'
import { Banner } from '../../components/Extended'
import { Details, ErrorNotice, LoadingState } from '../../components/Feedback'
import { CompactSelect } from '../../components/Form'
import { EmptyState, Page } from '../../components/Page'
import {
	formatUnreadableProjectReason,
	type HumanizedError,
	humanizeError,
} from '../../format/errors'
import { formatPath, useHomeDir } from '../../format/path'
import { formatWorkTitle, workTitlesFromList } from '../../format/work'
import { i18n, scoped } from '../../i18n'
import type { ShellOutletContext } from '../../shell/AppShell'
import { AggregateTable, Stat } from './Aggregates'
import { formatPeriodDisplay } from './date-format'
import { RangeInput } from './RangeInput'
import { type BarTip, UsageChart } from './UsageChart'
import styles from './UsagePage.module.css'
import {
	all,
	connectionKey,
	dayOf,
	type Granularity,
	modelLabel,
	phaseLabel,
	phaseName,
	totals,
	type UsageRecord,
	type UsageTotals,
} from './usage-data'

const t = scoped('usage')

export function UsagePage() {
	const [granularity, setGranularity] = useState<Granularity>('day')
	const [from, setFrom] = useState('')
	const [to, setTo] = useState('')
	const [data, setData] = useState<CommandOutput<'usage.list'>>()
	const [error, setError] = useState<HumanizedError>()
	const [workId, setWorkId] = useState(all)
	const [phase, setPhase] = useState(all)
	const [model, setModel] = useState(all)
	const [titles, setTitles] = useState<ReadonlyMap<string, string>>(new Map())
	const [tip, setTip] = useState<BarTip | null>(null)
	const tooltipId = useId()
	const home = useHomeDir()
	const outlet = useOutletContext<ShellOutletContext | undefined>()
	const library = outlet?.library
	const config = outlet?.config
	const cfg = config && !('configError' in config) ? config : undefined
	useEffect(() => {
		let active = true
		let cancelCurrent: (() => void) | undefined
		function load() {
			cancelCurrent?.()
			const request = window.novelive.call('usage.list', {})
			cancelCurrent = () => request.cancel()
			request.promise.then(
				(value) => {
					if (active) {
						setData(value)
						setError(undefined)
					}
				},
				(failure: unknown) => {
					if (active) setError(humanizeError(failure))
				},
			)
		}
		const off = window.novelive.on('creator.ready', () => {
			load()
		})
		// 制作在后台烧模型时页面跟着走：行落库后创作端发
		// usage.recorded（已在后端按 ~2s 合并突发），这里收到就重取，
		// 不需要手动刷新。事件不含行数据，重取走的还是 usage.list。
		const offUsage = window.novelive.on('event', (envelope) => {
			if (envelope.scope === 'app' && usageRecordedEvent.check(envelope.event))
				load()
		})
		load()
		return () => {
			active = false
			off()
			offUsage()
			cancelCurrent?.()
		}
	}, [])
	// 作品标题来自共享书库（CON-1）：不再单独拉 library.list；
	// 书库事件驱动刷新让标题在制作/导入后自动保持新鲜。
	useEffect(() => {
		if (library?.status !== 'ready') return
		setTitles(workTitlesFromList(library.works))
	}, [library, library?.works, library?.status])
	const records = useMemo(
		() => data?.records.map(({ usage }) => usage) ?? [],
		[data],
	)
	const titleOf = (workId: string) => formatWorkTitle(titles, workId)
	const selectOptions = (
		pick: (record: UsageRecord) => string,
		label: string,
		name: (value: string) => string = (value) => value,
	) => [
		{ value: all, label },
		...[...new Set(records.map(pick))]
			.sort()
			.map((value) => ({ value, label: name(value) })),
	]
	const periodOf = (at: number) =>
		granularity === 'month' ? dayOf(at).slice(0, 7) : dayOf(at)
	const periods = records.map((r) => periodOf(r.at)).sort()
	const first = periods[0] ?? ''
	const last = periods.at(-1) ?? ''
	// 「按天」缺省看最近 14 天（含今天）：from/to 留空即默认区间，
	// 输入框显示的也是生效边界；「按月」仍由数据首末月决定。
	const today = dayOf(Date.now())
	const defaultFrom = dayOf(Date.now() - 13 * 86400000)
	const effFrom = granularity === 'day' ? from || defaultFrom : from || first
	const effTo = granularity === 'day' ? to || today : to || last
	const shown = records.filter((record) => {
		const period = periodOf(record.at)
		return (
			(!workId || record.link.workId === workId) &&
			(!phase || record.phase === phase) &&
			(!model || connectionKey(record) === model) &&
			(!effFrom || period >= effFrom) &&
			(!effTo || period <= effTo)
		)
	})
	// 连接 key → 人读模型名：selectOptions 只拿得到 key，先按 key 记一份。
	const modelLabels = new Map<string, string>()
	for (const record of records) {
		const key = connectionKey(record)
		if (!modelLabels.has(key)) modelLabels.set(key, modelLabel(record, cfg))
	}
	const sum = totals(shown)
	const byPeriod = new Map<string, UsageRecord[]>()
	const byModel = new Map<string, UsageRecord[]>()
	const byWork = new Map<
		string,
		{ records: UsageRecord[]; phases: Map<string, UsageRecord[]> }
	>()
	for (const record of shown) {
		const period = periodOf(record.at)
		const rows = byPeriod.get(period)
		if (rows) rows.push(record)
		else byPeriod.set(period, [record])
		const key = connectionKey(record)
		const modelRows = byModel.get(key)
		if (modelRows) modelRows.push(record)
		else byModel.set(key, [record])
		let work = byWork.get(record.link.workId)
		if (!work) {
			work = { records: [], phases: new Map() }
			byWork.set(record.link.workId, work)
		}
		work.records.push(record)
		const phaseRows = work.phases.get(record.phase)
		if (phaseRows) phaseRows.push(record)
		else work.phases.set(record.phase, [record])
	}
	// 「按天」把默认/所选区间里没记录的日期补零，
	// 免得唯一活跃日画成一根顶天立地的孤柱。
	const perPeriod = [...byPeriod]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([period, rows]) => ({ period, ...totals(rows) }))
	if (granularity === 'day' && effFrom && effTo) {
		const filled = []
		const rows = new Map(perPeriod.map((row) => [row.period, row]))
		const end = new Date(`${effTo}T12:00:00`)
		for (
			const day = new Date(`${effFrom}T12:00:00`);
			day <= end;
			day.setDate(day.getDate() + 1)
		) {
			const period = dayOf(day.getTime())
			filled.push(rows.get(period) ?? { period, ...totals([]) })
		}
		perPeriod.length = 0
		perPeriod.push(...filled)
	}
	const perModel = [...byModel]
		.map(([name, rows]) => ({
			key: name,
			label: modelLabel(rows[0], cfg),
			totals: totals(rows),
		}))
		.sort((a, b) => b.totals.calls - a.totals.calls)
	const works = [...byWork].sort(([a], [b]) => a.localeCompare(b))
	const phaseOrder = Object.keys(phaseName)
	const phases = [...new Set(shown.map((r) => r.phase))].sort(
		(a, b) => phaseOrder.indexOf(a) - phaseOrder.indexOf(b),
	)

	// 无法读取的作品按本地化原因归组：每条原因一行，
	// 同因多部合成「N 部作品无法读取」（DESIGN.md 同类问题合成一条）
	const unreadableGroups = [
		...Map.groupBy(data?.unreadableProjects ?? [], (project) =>
			formatUnreadableProjectReason(project.reason),
		).entries(),
	]

	const tipContent = (day: string, dayTotals: UsageTotals) => (
		<>
			<span className={styles.tipTitle}>
				{formatPeriodDisplay(day, granularity)}
			</span>
			<span className={styles.tipLine}>
				{t('{{calls}} 次', {
					calls: dayTotals.calls.toLocaleString(i18n.language),
				})}
				{' · '}
				{t('输入 {{input}} / 输出 {{output}}', {
					input: dayTotals.input.toLocaleString(i18n.language),
					output: dayTotals.output.toLocaleString(i18n.language),
				})}
				{dayTotals.images
					? t(' · {{images}} 张', {
							images: dayTotals.images.toLocaleString(i18n.language),
						})
					: ''}
			</span>
		</>
	)
	const showTip = (
		day: string,
		dayTotals: UsageTotals,
		target: HTMLElement,
	) => {
		setTip((current) => ({
			day,
			anchor: target,
			pinned: current?.day === day ? current.pinned : false,
			content: tipContent(day, dayTotals),
		}))
	}
	/** 点击柱条切换钉住：钉住的提示卡不随 hover/blur 收起（aria-pressed） */
	const togglePin = (
		day: string,
		dayTotals: UsageTotals,
		target: HTMLElement,
	) => {
		setTip((current) =>
			current?.day === day && current.pinned
				? null
				: {
						day,
						anchor: target,
						pinned: true,
						content: tipContent(day, dayTotals),
					},
		)
	}
	// hover/blur 只收起未钉住的提示卡
	const hideTip = (day: string) =>
		setTip((current) =>
			current?.day === day && !current.pinned ? null : current,
		)

	// 提示卡打开期间按 Escape 关闭（与控件库 Tooltip 一致）；
	// 数据刷新后锚点柱条已不在当前过滤结果中时一并收起
	const tipGone =
		tip !== null && !perPeriod.some((row) => row.period === tip.day)
	useEffect(() => {
		if (!tip) return
		if (tipGone) {
			setTip(null)
			return
		}
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') setTip(null)
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [tip, tipGone])

	return (
		<Page title={t('用量')}>
			<div className={styles.content}>
				{error && <ErrorNotice error={error} />}
				{!data && !error && <LoadingState text={t('正在读取用量')} />}
				{data && (
					<>
						{data.unreadableProjects.length > 0 && (
							<div role="alert">
								<Banner kind="warning">
									<span className={styles.unreadable}>
										<span className={styles.unreadableLead}>
											{t('部分作品无法读取，未计入统计')}
										</span>
										{unreadableGroups.map(([reason, group]) => (
											<span key={reason}>
												{group.length === 1
													? t('一部作品无法读取')
													: t('{{count}} 部作品无法读取', {
															count: group.length,
														})}
												{' · '}
												{reason}
											</span>
										))}
									</span>
								</Banner>
								<Details className={styles.unreadableDetails}>
									{data.unreadableProjects.map((project) => (
										<div key={project.projectId}>
											<strong>{project.title ?? t('无法读取的工程')}</strong>
											{' · '}
											{formatUnreadableProjectReason(project.reason)}
											{project.directory
												? ` · ${formatPath(project.directory, home)}`
												: ''}
											{/* 原始 id 不是标签：只作排查线索，短格式随行进折叠详情 */}
											{` · ${t('标识 {{id}}', { id: project.projectId.slice(0, 8) })}`}
										</div>
									))}
								</Details>
							</div>
						)}
						{records.length === 0 ? (
							<EmptyState
								icon={BarChart3}
								title={t('暂无用量记录')}
								text={t('开始创作后，这里会记录每次模型调用。')}
								card
							/>
						) : (
							<>
								<div className={styles.filters}>
									<CompactSelect<Granularity>
										aria-label={t('统计粒度')}
										options={[
											{ value: 'day', label: t('按天') },
											{ value: 'month', label: t('按月') },
										]}
										value={granularity}
										onChange={(value) => {
											setGranularity(value)
											setFrom('')
											setTo('')
										}}
									/>
									<CompactSelect
										aria-label={t('作品')}
										options={selectOptions(
											(r) => r.link.workId,
											t('全部作品'),
											titleOf,
										)}
										value={workId}
										onChange={setWorkId}
									/>
									<CompactSelect
										aria-label={t('阶段')}
										options={selectOptions(
											(r) => r.phase,
											t('全部阶段'),
											phaseLabel,
										)}
										value={phase}
										onChange={setPhase}
									/>
									<CompactSelect
										aria-label={t('模型')}
										options={selectOptions(
											connectionKey,
											t('全部模型'),
											(key) => modelLabels.get(key) ?? key,
										)}
										value={model}
										onChange={setModel}
									/>
									<span className={styles.range}>
										<RangeInput
											granularity={granularity}
											ariaLabel={t('开始日期')}
											value={from || effFrom}
											max={to || effTo || undefined}
											onChange={setFrom}
										/>
										<span>{t('到')}</span>
										<RangeInput
											granularity={granularity}
											ariaLabel={t('结束日期')}
											value={to || effTo}
											min={from || effFrom || undefined}
											onChange={setTo}
										/>
									</span>
								</div>
								{!shown.length ? (
									<EmptyState
										icon={BarChart3}
										title={t('暂无用量记录')}
										text={t('换个过滤条件试试。')}
										card
									/>
								) : (
									<>
										<div className={styles.totals}>
											<Stat
												icon={Activity}
												label={t('调用次数')}
												value={sum.calls.toLocaleString(i18n.language)}
												unit={t('次')}
											/>
											<Stat
												icon={FileText}
												label={t('文本 tokens')}
												value={(sum.input + sum.output).toLocaleString(
													i18n.language,
												)}
												hint={t('输入 {{input}} / 输出 {{output}}', {
													input: sum.input.toLocaleString(i18n.language),
													output: sum.output.toLocaleString(i18n.language),
												})}
											/>
											<Stat
												icon={Image}
												label={t('图片')}
												value={sum.images.toLocaleString(i18n.language)}
												unit={t('张')}
											/>
										</div>
										<Card
											className={styles.panel}
											role="region"
											aria-label={
												granularity === 'month'
													? t('每月调用次数')
													: t('每日调用次数')
											}
										>
											<h2 className={styles.sectionTitle}>
												{granularity === 'month'
													? t('每月调用次数')
													: t('每日调用次数')}
											</h2>
											<UsageChart
												granularity={granularity}
												perPeriod={perPeriod}
												tip={tip}
												onShowTip={showTip}
												onHideTip={hideTip}
												onTogglePin={togglePin}
												tooltipId={tooltipId}
											/>
										</Card>
										<Card
											className={styles.panel}
											role="region"
											aria-label={
												granularity === 'month' ? t('按月汇总') : t('按日汇总')
											}
										>
											<h2 className={styles.sectionTitle}>
												{granularity === 'month'
													? t('按月汇总')
													: t('按日汇总')}
											</h2>
											<AggregateTable
												leadHeader={
													granularity === 'month' ? t('月份') : t('日期')
												}
												rows={perPeriod
													.filter((row) => row.calls > 0)
													.reverse()
													.map((row) => ({
														key: row.period,
														label: formatPeriodDisplay(row.period, granularity),
														dateTime: row.period,
														totals: row,
													}))}
											/>
										</Card>
										<Card
											className={styles.panel}
											role="region"
											aria-label={t('按模型汇总')}
										>
											<h2 className={styles.sectionTitle}>{t('按模型汇总')}</h2>
											<AggregateTable
												leadHeader={t('模型')}
												quietLead
												rows={perModel}
											/>
										</Card>
										<Card
											className={styles.panel}
											role="region"
											aria-label={t('按作品 × 阶段')}
										>
											<h2 className={styles.sectionTitle}>
												{t('按作品 × 阶段')}
											</h2>
											<table className={styles.table}>
												<thead>
													<tr>
														<th>{t('作品')}</th>
														{phases.map((p) => (
															<th key={p}>{phaseLabel(p)}</th>
														))}
													</tr>
												</thead>
												<tbody>
													{works.map(([work, bucket]) => {
														return (
															<tr key={work} className="hover-row">
																<td>{titleOf(work)}</td>
																{phases.map((p) => {
																	const cell = totals(
																		bucket.phases.get(p) ?? [],
																	)
																	return (
																		<td key={p} data-label={phaseLabel(p)}>
																			{cell.calls ? (
																				t('{{calls}} 次', {
																					calls: cell.calls.toLocaleString(
																						i18n.language,
																					),
																				}) +
																				(cell.images
																					? t(' · {{images}} 张', {
																							images:
																								cell.images.toLocaleString(
																									i18n.language,
																								),
																						})
																					: '')
																			) : (
																				<span className={styles.none}>—</span>
																			)}
																		</td>
																	)
																})}
															</tr>
														)
													})}
												</tbody>
											</table>
										</Card>
									</>
								)}
							</>
						)}
					</>
				)}
			</div>
		</Page>
	)
}
