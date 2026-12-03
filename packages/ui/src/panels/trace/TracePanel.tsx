import { type CommandOutput, commandError } from '@novelive/creator/contract'
import {
	AlertTriangle,
	ArrowLeft,
	ChevronLeft,
	ChevronRight,
	CircleCheck,
	CircleX,
	Clock,
	XCircle,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
	Button,
	CompactSelect,
	Details,
	Drawer,
	EmptyState,
	ErrorNotice,
	LoadingState,
	Spinner,
} from '../../components'
import { formatChapterLabelFor } from '../../format/chapter'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { i18n, msg, scoped } from '../../i18n'
import styles from './TracePanel.module.css'

const t = scoped('trace')

type RunListOutput = CommandOutput<'agentTrace.runs'>
type RunSummary = RunListOutput['runs'][number]
type RunDetailOutput = Extract<CommandOutput<'agentTrace.run'>, { found: true }>
type TraceEvent = RunDetailOutput['events'][number]

/** Agent 运行阶段的本地化展示名；journal 里的阶段集合是开放的，查不到时退回原文。 */
// Keys are the exact stage tokens the journal records
// (pipeline/writing, import/epub/illustrations, preview, synthesis);
// a missing entry leaks the raw internal token into the UI (TRACE-2/TR-1).
const stageName: Record<string, string> = {
	preview: msg('全书预览'),
	synthesis: msg('综合'),
	'import-screening': msg('插图筛选'),
	chat: msg('对话'),
	write: msg('写'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
}
const stageLabel = (stage: string) =>
	stageName[stage] ? t(stageName[stage]) : stage

/** 结局展示：面向创作者的状态词，绝不出现内部码。 */
const outcomeMeta: Record<
	RunSummary['status'],
	{ tone: string; label: () => string }
> = {
	running: { tone: 'running', label: () => t('进行中') },
	ok: { tone: 'ok', label: () => t('完成') },
	partial: { tone: 'partial', label: () => t('部分完成') },
	escalated: { tone: 'escalated', label: () => t('未完成') },
	interrupted: { tone: 'interrupted', label: () => t('已中断') },
}

function OutcomeMark({ status }: { status: RunSummary['status'] }) {
	const meta = outcomeMeta[status]
	return (
		<span className={styles.statusMark} data-tone={meta.tone}>
			{status === 'running' ? (
				<Spinner size={12} />
			) : status === 'ok' ? (
				<CircleCheck aria-hidden="true" size={12} strokeWidth={1.8} />
			) : status === 'partial' ? (
				<AlertTriangle aria-hidden="true" size={12} strokeWidth={1.8} />
			) : status === 'interrupted' ? (
				<XCircle aria-hidden="true" size={12} strokeWidth={1.8} />
			) : (
				<CircleX aria-hidden="true" size={12} strokeWidth={1.8} />
			)}
			<span className={status === 'running' ? 'ink-shimmer' : undefined}>
				{meta.label()}
			</span>
		</span>
	)
}

function formatTime(at: number): string {
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return ''
	return new Intl.DateTimeFormat(i18n.language, {
		dateStyle: 'medium',
		timeStyle: 'short',
	}).format(date)
}

function formatTokens(value: number): string {
	return new Intl.NumberFormat(i18n.language).format(value)
}

/** 一次 run 的摘要卡：阶段、结局、轮次/工具/用量数字；点开看事件与详情。 */
function RunCard({ run, onOpen }: { run: RunSummary; onOpen(): void }) {
	return (
		<li>
			<button type="button" className={styles.runCard} onClick={onOpen}>
				<div className={styles.runHead}>
					<span className={styles.runStage}>{stageLabel(run.stage)}</span>
					<OutcomeMark status={run.status} />
				</div>
				<div className={styles.runMeta}>
					<time dateTime={new Date(run.startedAt).toISOString()}>
						{formatTime(run.startedAt)}
					</time>
					<span>
						{t('提示词 v{{version}}', { version: run.promptVersion })}
					</span>
					{run.usage ? (
						<span>
							{t('输入 {{input}} · 输出 {{output}}', {
								input: formatTokens(run.usage.input),
								output: formatTokens(run.usage.output),
							})}
						</span>
					) : null}
					{run.usage && run.usage.cacheRead > 0 ? (
						<span>
							{t('缓存命中 {{tokens}}', {
								tokens: formatTokens(run.usage.cacheRead),
							})}
						</span>
					) : null}
				</div>
			</button>
		</li>
	)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 工具名的创作者展示名：finish 工具（submit_*）是各阶段的提交动作，
 * 只读调查工具按动词本地化；未登记的内部工具名退化为通用「调用工具」，
 * 绝不把 snake_case 内部名直接摆进时间线。
 */
const knownToolName: Record<string, string> = {
	search_source: msg('搜索原文'),
	read_source: msg('阅读原文'),
	read_preview: msg('读章节预览'),
	lookup_bible: msg('查设定集'),
	search_bible: msg('搜索设定集'),
	read_bible_entry: msg('读设定条目'),
	find_term: msg('查术语'),
	check_nvs: msg('检查剧本'),
	search_assets: msg('搜索素材'),
	list_assets: msg('列出素材'),
	stage_state: msg('查演出状态'),
	list_registry: msg('查素材注册表'),
	budget_status: msg('查预算状态'),
	recall_history: msg('回忆历史'),
	read_script: msg('读剧本'),
	read_rules: msg('读规则'),
	diff_versions: msg('对比版本'),
	get_work_overview: msg('看作品概览'),
	get_production_issues: msg('查生产问题'),
	read_trace: msg('读运行追踪'),
	read_chapter_preview: msg('读章节预览'),
	view_asset: msg('查看素材图'),
	spawn_agent: msg('派出子任务'),
	draft_rules: msg('起草规则'),
}

function toolLabel(name: string): string {
	if (name.startsWith('submit_') || name.startsWith('finish'))
		return t('提交结果')
	const key = knownToolName[name]
	return key ? t(key) : t('调用工具')
}

/** 事件行的创作者文案：按 kind 取摘要载荷里的数字与名称，不渲染原始 JSON。 */
function eventText(event: TraceEvent): string {
	const payload = event.payload
	if (!isRecord(payload)) return ''
	switch (event.kind) {
		case 'cache':
			return payload.decision === 'hit'
				? t('复用已有结果')
				: payload.reason === 'reuse_disabled'
					? t('本次未启用复用')
					: t('未找到可复用结果')
		case 'model_attempt': {
			const count = typeof payload.attempt === 'number' ? payload.attempt : 0
			if (payload.status === 'cancelled') return t('已中断')
			if (payload.status !== 'completed') return t('发生错误')
			return typeof payload.firstTokenMs === 'number'
				? t('第 {{count}} 次尝试 · 首次输出 {{output}} 毫秒', {
						count,
						output: formatTokens(payload.firstTokenMs),
					})
				: t('第 {{count}} 次尝试完成', { count })
		}
		case 'request': {
			const input = typeof payload.input === 'number' ? payload.input : 0
			const output = typeof payload.output === 'number' ? payload.output : 0
			const cacheRead =
				typeof payload.cacheRead === 'number' ? payload.cacheRead : 0
			return cacheRead > 0
				? t(
						'第 {{turn}} 轮 · 输入 {{input}} · 输出 {{output}} · 缓存命中 {{cache}}',
						{
							turn: typeof payload.turn === 'number' ? payload.turn : 0,
							input: formatTokens(input),
							output: formatTokens(output),
							cache: formatTokens(cacheRead),
						},
					)
				: t('第 {{turn}} 轮 · 输入 {{input}} · 输出 {{output}}', {
						turn: typeof payload.turn === 'number' ? payload.turn : 0,
						input: formatTokens(input),
						output: formatTokens(output),
					})
		}
		case 'tool_call':
			return typeof payload.tool === 'string' && payload.tool
				? toolLabel(payload.tool)
				: t('调用工具')
		case 'tool_result': {
			const tool =
				typeof payload.tool === 'string' && payload.tool
					? toolLabel(payload.tool)
					: t('调用工具')
			return payload.isError === true
				? t('{{tool}} 返回错误', { tool })
				: t('{{tool}} 完成', { tool })
		}
		case 'verify': {
			const rejected = Array.isArray(payload.rejected)
				? payload.rejected.length
				: 0
			return rejected > 0
				? t('校验退回 {{count}} 项', { count: rejected })
				: t('校验通过')
		}
		case 'budget':
			return t('预算提醒：剩余 {{count}} 轮', {
				count: typeof payload.remaining === 'number' ? payload.remaining : 0,
			})
		case 'retry':
			return t('第 {{count}} 次重试', {
				count: typeof payload.attempt === 'number' ? payload.attempt : 0,
			})
		case 'compact':
			return t('上下文已压缩')
		case 'error':
			return t('发生错误')
		default:
			return ''
	}
}

const eventKindLabel: Record<string, () => string> = {
	request: () => t('请求'),
	model_attempt: () => t('模型尝试'),
	cache: () => t('结果复用'),
	tool_call: () => t('工具'),
	tool_result: () => t('工具'),
	verify: () => t('校验'),
	budget: () => t('预算'),
	retry: () => t('重试'),
	compact: () => t('压缩'),
	error: () => t('错误'),
}

function Stat({ label, value }: { label: string; value: string }) {
	return (
		<div className={styles.stat}>
			<dd className={styles.statValue}>{value}</dd>
			<dt className={styles.statLabel}>{label}</dt>
		</div>
	)
}

/** 单个 run 的展开视图：统计、事件时间线、折叠的原始数据。 */
function RunDetail({
	workId,
	runId,
	onBack,
}: {
	workId: string
	runId: string
	onBack(): void
}) {
	const [detail, setDetail] = useState<RunDetailOutput | undefined>()
	const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
	const [failure, setFailure] = useState<HumanizedError>()

	useEffect(() => {
		let active = true
		const request = window.novelive.call('agentTrace.run', {
			workId,
			runId,
			detail: 'full',
		})
		void request.promise.then(
			(result) => {
				if (!active) return
				if (result.found) {
					setDetail(result)
					setState('ready')
				} else {
					setState('failed')
				}
			},
			(cause: unknown) => {
				if (!active) return
				setFailure(humanizeError(cause))
				setState('failed')
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, runId])

	if (state === 'loading') return <LoadingState text={t('正在读取运行详情…')} />
	if (state === 'failed' || !detail)
		return (
			<ErrorNotice
				message={t('无法读取这次运行的详情。')}
				detail={failure?.detail ?? failure?.message}
			/>
		)

	const { summary, stats, events } = detail
	const usage = summary.usage
	const raw = {
		...(detail.result !== undefined ? { result: detail.result } : {}),
		...(detail.unresolved !== undefined
			? { unresolved: detail.unresolved }
			: {}),
	}
	return (
		<div>
			<div className={styles.detailHead}>
				<Button variant="ghost" size="sm" icon={ArrowLeft} onClick={onBack}>
					{t('返回列表')}
				</Button>
				<h3 className={styles.detailTitle}>
					{stageLabel(summary.stage)} ·{' '}
					{t('提示词 v{{version}}', { version: summary.promptVersion })}
				</h3>
				<OutcomeMark status={summary.status} />
			</div>
			<dl className={styles.statGrid}>
				<Stat label={t('轮次')} value={formatTokens(stats.turns)} />
				<Stat label={t('工具调用')} value={formatTokens(stats.toolCalls)} />
				<Stat
					label={t('校验退回')}
					value={formatTokens(stats.verifyRejections)}
				/>
				{usage ? (
					<>
						<Stat label={t('输入 token')} value={formatTokens(usage.input)} />
						<Stat label={t('输出 token')} value={formatTokens(usage.output)} />
						<Stat label={t('缓存命中')} value={formatTokens(usage.cacheRead)} />
						<Stat
							label={t('缓存写入')}
							value={formatTokens(usage.cacheWrite)}
						/>
					</>
				) : null}
				{stats.compactions > 0 ? (
					<Stat label={t('压缩次数')} value={formatTokens(stats.compactions)} />
				) : null}
				{stats.retries > 0 ? (
					<Stat label={t('重试次数')} value={formatTokens(stats.retries)} />
				) : null}
			</dl>
			{summary.unresolvedCount > 0 ? (
				<p className={styles.notice} role="status">
					{t('有 {{count}} 项未通过校验，结果不完整。', {
						count: summary.unresolvedCount,
					})}
				</p>
			) : null}
			{summary.reason ? (
				<p className={styles.notice} role="status">
					{t('未完成任务，可重跑这一阶段。')}
				</p>
			) : null}
			{events.length > 0 ? (
				<ol className={styles.eventList}>
					{events.map((event) => (
						<li className={styles.eventRow} key={event.seq}>
							<span className={styles.eventKind}>
								{(eventKindLabel[event.kind] ?? (() => event.kind))()}
							</span>
							<span className={styles.eventText}>{eventText(event)}</span>
						</li>
					))}
				</ol>
			) : null}
			<Details>
				<pre className={styles.mono}>
					{JSON.stringify(
						{
							runId: summary.runId,
							workflowId: summary.workflowId,
							parentRunId: summary.parentRunId,
							reusedFromRunId: summary.reusedFromRunId,
							scopeKey: summary.scopeKey,
							promptId: summary.promptId,
							promptVersion: summary.promptVersion,
							model: summary.model,
							role: summary.role,
							...(summary.reason ? { reason: summary.reason } : {}),
							...raw,
							events: detail.events.map((event) => ({
								seq: event.seq,
								kind: event.kind,
								payload: event.payload,
							})),
						},
						null,
						2,
					)}
				</pre>
			</Details>
		</div>
	)
}

function RunList({
	workId,
	chapterId,
	stage,
	onSelect,
}: {
	workId: string
	chapterId?: string
	stage?: string
	onSelect(runId: string): void
}) {
	const [page, setPage] = useState(0)
	const [data, setData] = useState<RunListOutput | undefined>()
	const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
	const [failure, setFailure] = useState<HumanizedError>()

	useEffect(() => {
		let active = true
		setState('loading')
		const request = window.novelive.call('agentTrace.runs', {
			workId,
			...(chapterId ? { chapterId } : {}),
			...(stage ? { stage } : {}),
			page,
		})
		void request.promise.then(
			(result) => {
				if (!active) return
				setData(result)
				setState('ready')
			},
			(cause: unknown) => {
				if (!active) return
				setFailure(humanizeError(cause))
				setState('failed')
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [workId, chapterId, stage, page])

	if (state === 'loading' && !data)
		return <LoadingState text={t('正在读取运行记录…')} />
	if (state === 'failed')
		return (
			<ErrorNotice
				message={t('无法读取运行记录，请关闭后重试。')}
				detail={failure?.detail ?? failure?.message}
			/>
		)
	if (!data || data.runs.length === 0)
		return (
			<EmptyState
				icon={Clock}
				title={t('还没有运行记录')}
				text={t('制作运行开始后，每一次模型运行的详情会显示在这里。')}
			/>
		)

	return (
		<div>
			<ul className={styles.runList}>
				{data.runs.map((run) => (
					<RunCard
						key={run.runId}
						run={run}
						onOpen={() => onSelect(run.runId)}
					/>
				))}
			</ul>
			{data.total > data.pageSize ? (
				<div className={styles.pager}>
					<Button
						variant="ghost"
						size="sm"
						icon={ChevronLeft}
						disabled={data.page === 0}
						onClick={() => setPage((value) => Math.max(0, value - 1))}
						aria-label={t('上一页')}
					/>
					<span className={styles.pagerLabel}>
						{t('第 {{page}} / {{total}} 页', {
							page: data.page + 1,
							total: Math.max(1, Math.ceil(data.total / data.pageSize)),
						})}
					</span>
					<Button
						variant="ghost"
						size="sm"
						icon={ChevronRight}
						disabled={!data.hasMore}
						onClick={() => setPage((value) => value + 1)}
						aria-label={t('下一页')}
					/>
				</div>
			) : null}
		</div>
	)
}

const wholeWork = ''

/**
 * 运行追踪面板：按章节查看每一次 Agent 运行的提示词版本、轮次、
 * 工具调用摘要、校验判定、用量与缓存命中和结局。面向创作者的
 * 文案在上层，原始数据收进折叠的「详细信息」。
 */
export function TracePanel({
	workId,
	chapters,
	chapterId,
	open,
	onClose,
}: {
	workId: string
	/** 章节列表（次序决定序数标签）；传空数组时退化为整作品视图。 */
	chapters: readonly { chapterId: string; title?: string }[]
	chapterId?: string
	open: boolean
	onClose(): void
}) {
	const [selectedChapter, setSelectedChapter] = useState(chapterId ?? wholeWork)
	const [stage, setStage] = useState(wholeWork)
	const [runId, setRunId] = useState<string | null>(null)

	useEffect(() => {
		if (open) {
			setSelectedChapter(chapterId ?? wholeWork)
			setRunId(null)
		}
	}, [open, chapterId])

	const title = selectedChapter
		? t('运行追踪 · {{title}}', {
				title: formatChapterLabelFor(chapters, selectedChapter),
			})
		: t('运行追踪 · 整部作品')

	const [stages, setStages] = useState<string[]>([])
	useEffect(() => {
		if (!open) return
		let active = true
		const request = window.novelive.call('agentTrace.runs', {
			workId,
			pageSize: 1,
		})
		void request.promise.then(
			(result) => {
				if (active) setStages(result.stages)
			},
			(cause: unknown) => {
				// 阶段筛选的初始探测：列表主体自己会读取并展示失败，
				// 这里只抑制重复错误——主错误从 RunList 的读取路径传播。
				// 取消与创作端断开同属此列；其余错误让 unhandledrejection 边界可见呈现。
				if (
					commandError.check(cause) &&
					(cause.code === 'cancelled' || cause.code === 'creator_down')
				)
					return
				throw cause
			},
		)
		return () => {
			active = false
			request.cancel()
		}
	}, [open, workId])

	return (
		<Drawer open={open} title={title} onClose={onClose} width={560}>
			<section aria-label={t('运行追踪')}>
				{open ? (
					<>
						<div className={styles.filterBar}>
							{chapters.length > 0 ? (
								<CompactSelect
									value={selectedChapter}
									onChange={(value) => {
										setSelectedChapter(value)
										setRunId(null)
									}}
									options={[
										{ value: wholeWork, label: t('全部章节') },
										...chapters.map((chapter) => ({
											value: chapter.chapterId,
											label: formatChapterLabelFor(chapters, chapter.chapterId),
										})),
									]}
									aria-label={t('章节')}
								/>
							) : null}
							{stages.length > 0 ? (
								<CompactSelect
									value={stage}
									onChange={(value) => {
										setStage(value)
										setRunId(null)
									}}
									options={[
										{ value: wholeWork, label: t('全部阶段') },
										...stages.map((value) => ({
											value,
											label: stageLabel(value),
										})),
									]}
									aria-label={t('阶段')}
								/>
							) : null}
						</div>
						{runId ? (
							<RunDetail
								workId={workId}
								runId={runId}
								onBack={() => setRunId(null)}
							/>
						) : (
							<RunList
								key={`${selectedChapter} ${stage}`}
								workId={workId}
								chapterId={selectedChapter || undefined}
								stage={stage || undefined}
								onSelect={setRunId}
							/>
						)}
					</>
				) : null}
			</section>
		</Drawer>
	)
}
