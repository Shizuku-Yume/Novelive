import { type CommandOutput, commandError } from '@novelive/creator/contract'
import {
	AlertTriangle,
	ArrowLeft,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	CircleCheck,
	CircleX,
	Clock,
	Copy,
	XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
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
import { formatAssetLabel } from '../../format/asset'
import { formatChapterLabelFor } from '../../format/chapter'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { i18n, msg, scoped } from '../../i18n'
import styles from './TracePanel.module.css'

const t = scoped('trace')

type RunListOutput = CommandOutput<'agentTrace.runs'>
type RunSummary = RunListOutput['runs'][number]
type RunDetailOutput = Extract<CommandOutput<'agentTrace.run'>, { found: true }>
type TraceEvent = RunDetailOutput['events'][number]

/**
 * Agent 运行阶段的本地化展示名。键必须覆盖 journal 里出现的每一个
 * 阶段字面量（packages/creator 里 `stage: '<literal>'` 的全集，由
 * ui-trace-panel 测试对照真实枚举守护，新阶段绝不许以原文泄漏）。
 */
export const stageName: Record<string, string> = {
	preview: msg('全书预览'),
	synthesis: msg('综合'),
	'import-screening': msg('插图筛选'),
	write: msg('写剧本'),
	review: msg('审稿'),
	stage: msg('演出'),
	draw: msg('出图'),
	chat: msg('对话'),
	pick: msg('候选挑选'),
}
// 未登记的阶段名绝不以原文泄漏：退回一个通用的本地化标签。
const stageLabel = (stage: string) =>
	stageName[stage] ? t(stageName[stage]) : t('其他阶段')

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

/** 相对时间：刚发生的运行按分钟/小时/天近似，超出两天退回绝对日期。 */
export function formatRelativeTime(at: number): string {
	const diff = Date.now() - at
	if (diff < 0 || diff > 2 * 86400000) return formatTime(at)
	if (diff < 60000) return t('刚刚')
	if (diff < 3600000)
		return t('{{count}} 分钟前', { count: Math.floor(diff / 60000) })
	if (diff < 86400000)
		return t('{{count}} 小时前', { count: Math.floor(diff / 3600000) })
	return t('{{count}} 天前', { count: Math.floor(diff / 86400000) })
}

/** 运行耗时：秒以下精度无意义，长运行按 分/小时 粗粒度近似。 */
export function formatDuration(
	startedAt: number,
	endedAt: number | null,
): string {
	if (!endedAt || endedAt < startedAt) return ''
	const ms = endedAt - startedAt
	if (ms < 1000) return t('不到 1 秒')
	if (ms < 60000) return t('{{count}} 秒', { count: Math.round(ms / 1000) })
	if (ms < 3600000)
		return t('{{count}} 分钟', { count: Math.round(ms / 60000) })
	// 分钟四舍五入到 60 时必须进位到小时，否则会渲染出「1 小时 60 分钟」。
	const totalMinutes = Math.round(ms / 60000)
	return t('{{hours}} 小时 {{minutes}} 分钟', {
		hours: Math.floor(totalMinutes / 60),
		minutes: totalMinutes % 60,
	})
}

function formatTokens(value: number): string {
	return new Intl.NumberFormat(i18n.language).format(value)
}

/** 场景 id → 创作者可读的场景序号；解析不了就舍弃这一段，绝不渲染原始 id。 */
function sceneOrdinal(sceneId: string): string {
	const match = /(\d+)(?:\D*)$/.exec(sceneId)
	return match ? t('场景 {{index}}', { index: Number(match[1]) }) : ''
}

/** 一次 run 的摘要卡：阶段、归属（章节/场景/素材）、结局、耗时与用量；点开看事件与详情。 */
function RunCard({
	run,
	chapters,
	onOpen,
}: {
	run: RunSummary
	chapters: readonly { chapterId: string; title?: string }[]
	onOpen(): void
}) {
	const scope: string[] = []
	if (run.chapterId) scope.push(formatChapterLabelFor(chapters, run.chapterId))
	if (run.sceneId) {
		const scene = sceneOrdinal(run.sceneId)
		if (scene) scope.push(scene)
	}
	if (run.assetId) scope.push(formatAssetLabel(run.assetId))
	const duration = formatDuration(run.startedAt, run.endedAt)
	return (
		<li>
			<button type="button" className={styles.runCard} onClick={onOpen}>
				<div className={styles.runHead}>
					<span className={styles.runStage}>{stageLabel(run.stage)}</span>
					{scope.length > 0 ? (
						<span className={styles.runScope}>{scope.join(' · ')}</span>
					) : null}
					{run.parentRunId ? (
						<span className={styles.runChip}>{t('子任务')}</span>
					) : null}
					{run.reusedFromRunId ? (
						<span className={styles.runChip}>{t('复用结果')}</span>
					) : null}
					<OutcomeMark status={run.status} />
				</div>
				<div className={styles.runMeta}>
					<time
						dateTime={new Date(run.startedAt).toISOString()}
						title={formatTime(run.startedAt)}
					>
						{formatRelativeTime(run.startedAt)}
					</time>
					{duration ? <span>{duration}</span> : null}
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
	chapters,
	onBack,
}: {
	workId: string
	runId: string
	chapters: readonly { chapterId: string; title?: string }[]
	onBack(): void
}) {
	const [detail, setDetail] = useState<RunDetailOutput | undefined>()
	const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
	const [failure, setFailure] = useState<HumanizedError>()
	const [copied, setCopied] = useState(false)
	const [retrying, setRetrying] = useState(false)
	const [retried, setRetried] = useState(false)
	const [actionFailure, setActionFailure] = useState<HumanizedError>()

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
	const duration = formatDuration(summary.startedAt, summary.endedAt)
	// 重跑只对章节级流水线阶段（写/审/演出/出图）有意义：后端唯一的
	// 阶段级重跑入口是整章 production.retryChapter，且只对失败的章节开放；
	// 准备阶段（预览/综合/筛选）没有对应命令——不再摆出误导性的重跑暗示。
	const chapterStages: Record<string, true> = {
		write: true,
		review: true,
		stage: true,
		draw: true,
	}
	const canRetry =
		summary.chapterId !== null &&
		chapterStages[summary.stage] === true &&
		(summary.status === 'escalated' || summary.status === 'interrupted')
	const scope: string[] = []
	if (summary.chapterId)
		scope.push(formatChapterLabelFor(chapters, summary.chapterId))
	if (summary.sceneId) {
		const scene = sceneOrdinal(summary.sceneId)
		if (scene) scope.push(scene)
	}
	if (summary.assetId) scope.push(formatAssetLabel(summary.assetId))
	const detailJson = JSON.stringify(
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
	)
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
			{scope.length > 0 ? (
				<p className={styles.detailScope}>{scope.join(' · ')}</p>
			) : null}
			<dl className={styles.statGrid}>
				<Stat label={t('轮次')} value={formatTokens(stats.turns)} />
				<Stat label={t('工具调用')} value={formatTokens(stats.toolCalls)} />
				<Stat
					label={t('校验退回')}
					value={formatTokens(stats.verifyRejections)}
				/>
				{duration ? <Stat label={t('耗时')} value={duration} /> : null}
				<Stat label={t('开始时间')} value={formatTime(summary.startedAt)} />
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
			<div className={styles.detailActions}>
				<Button
					variant="ghost"
					size="sm"
					icon={Copy}
					onClick={() => {
						void navigator.clipboard
							.writeText(detailJson)
							.then(() => setCopied(true))
					}}
				>
					{copied ? t('已复制') : t('复制详情')}
				</Button>
				{canRetry && summary.chapterId ? (
					<Button
						variant="secondary"
						size="sm"
						disabled={retrying || retried}
						onClick={() => {
							if (!summary.chapterId) return
							const chapterId = summary.chapterId
							setRetrying(true)
							setActionFailure(undefined)
							// TR-4：「已重新排队」只在后端确实把章节重新排队之后才能亮出。
							// 制作队列与追踪记录可能脱节（任务早已重跑成功、制作已停止），
							// 先用 production.get 核对章节还在失败状态；后端 retryChapter
							// 对不在 needs_attention 的章节也会如实报错，双重防线。
							void window.novelive
								.call('production.get', { workId })
								.promise.then((snapshotOutput) => {
									const chapter = snapshotOutput.chapters.find(
										(item) => item.chapterId === chapterId,
									)
									if (chapter?.status !== 'waiting' || !chapter.issue)
										throw {
											code: 'invalid_config',
											message: t('这一章不在可重跑状态，请刷新后再试'),
											localized: true,
										}
									return window.novelive.call('production.retryChapter', {
										workId,
										chapterId,
									}).promise
								})
								.then(
									() => {
										setRetried(true)
										setRetrying(false)
									},
									(cause: unknown) => {
										setActionFailure(humanizeError(cause))
										setRetrying(false)
									},
								)
						}}
					>
						{retried ? t('已重新排队') : t('重跑这一章')}
					</Button>
				) : null}
			</div>
			{actionFailure ? (
				<ErrorNotice
					message={t('无法重跑，请重试。')}
					detail={actionFailure.detail ?? actionFailure.message}
				/>
			) : null}
			{summary.unresolvedCount > 0 ? (
				<p className={styles.notice} role="status">
					{t('有 {{count}} 项未通过校验，结果不完整。', {
						count: summary.unresolvedCount,
					})}
				</p>
			) : null}
			{events.length > 0 ? (
				<ol className={styles.eventList}>
					{events.map((event) => (
						<li className={styles.eventRow} key={event.seq}>
							<span className={styles.eventKind}>
								{(eventKindLabel[event.kind] ?? (() => t('记录')))()}
							</span>
							<span className={styles.eventText}>{eventText(event)}</span>
						</li>
					))}
				</ol>
			) : null}
			<Details>
				<pre className={styles.mono}>{detailJson}</pre>
			</Details>
		</div>
	)
}

/** 同一逻辑操作（workflowId）的一次折叠分组：多条子运行归一组。 */
function WorkflowGroup({
	runs,
	chapters,
	onSelect,
}: {
	runs: RunSummary[]
	chapters: readonly { chapterId: string; title?: string }[]
	onSelect(runId: string): void
}) {
	const [open, setOpen] = useState(runs.some((run) => run.status === 'running'))
	const running = runs.filter((run) => run.status === 'running').length
	return (
		<li className={styles.workflowGroup}>
			<button
				type="button"
				className={styles.workflowHead}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<ChevronDown
					className="nl-chevron"
					data-open={open}
					size={14}
					strokeWidth={1.8}
					aria-hidden="true"
				/>
				<span>
					{t('{{count}} 次相关运行', { count: runs.length })}
					{running > 0 ? t('（{{count}} 个进行中）', { count: running }) : ''}
				</span>
			</button>
			{open ? (
				<ul className={styles.runList}>
					{runs.map((run) => (
						<RunCard
							key={run.runId}
							run={run}
							chapters={chapters}
							onOpen={() => onSelect(run.runId)}
						/>
					))}
				</ul>
			) : null}
		</li>
	)
}

function RunList({
	workId,
	chapterId,
	stage,
	chapters,
	onSelect,
}: {
	workId: string
	chapterId?: string
	stage?: string
	chapters: readonly { chapterId: string; title?: string }[]
	onSelect(runId: string): void
}) {
	const [page, setPage] = useState(0)
	const [data, setData] = useState<RunListOutput | undefined>()
	const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
	const [failure, setFailure] = useState<HumanizedError>()

	const reload = useRef(0)
	const query = useCallback(
		(background: boolean) => {
			const generation = ++reload.current
			if (!background) setState('loading')
			const request = window.novelive.call('agentTrace.runs', {
				workId,
				...(chapterId ? { chapterId } : {}),
				...(stage ? { stage } : {}),
				page,
			})
			void request.promise.then(
				(result) => {
					if (reload.current !== generation) return
					setData(result)
					setState('ready')
				},
				(cause: unknown) => {
					if (reload.current !== generation) return
					if (background) return
					setFailure(humanizeError(cause))
					setState('failed')
				},
			)
			return request
		},
		[workId, chapterId, stage, page],
	)

	useEffect(() => {
		const request = query(false)
		return () => request.cancel()
	}, [query])

	// 制作快照事件意味着后台运行在推进：跟着刷新一次；
	// 列表里还有进行中的运行时兜底每 4 秒拉一次。调度器一次状态迁移
	// 连发多个快照事件，用尾沿定时器合并——突发期内只补一次查询，
	// 而不是叠出一串相同的 IPC。
	const hasRunning = data?.runs.some((run) => run.status === 'running') ?? false
	useEffect(() => {
		let timer: number | undefined
		const off = window.novelive.on('event', (envelope) => {
			if (envelope.scope !== 'work' || envelope.scopeId !== workId) return
			if (envelope.event.type !== 'production.snapshot') return
			if (timer !== undefined) return
			timer = window.setTimeout(() => {
				timer = undefined
				query(true)
			}, 300)
		})
		return () => {
			off()
			if (timer !== undefined) window.clearTimeout(timer)
		}
	}, [workId, query])
	useEffect(() => {
		if (!hasRunning) return
		const timer = window.setInterval(() => query(true), 4000)
		return () => window.clearInterval(timer)
	}, [hasRunning, query])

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

	// 同一 workflowId 的多次运行归为一组折叠卡；单运行的组直接铺平，
	// 组次序按最新一条运行保持在列表里的位置。
	const groups: { workflowId: string; runs: RunSummary[] }[] = []
	const byWorkflow = new Map<string, RunSummary[]>()
	for (const run of data.runs) {
		const bucket = byWorkflow.get(run.workflowId)
		if (bucket) bucket.push(run)
		else {
			const created = [run]
			byWorkflow.set(run.workflowId, created)
			groups.push({ workflowId: run.workflowId, runs: created })
		}
	}

	return (
		<div>
			<ul className={styles.runList}>
				{groups.map((group) =>
					group.runs.length === 1 ? (
						<RunCard
							key={group.runs[0].runId}
							run={group.runs[0]}
							chapters={chapters}
							onOpen={() => onSelect(group.runs[0].runId)}
						/>
					) : (
						<WorkflowGroup
							key={group.workflowId}
							runs={group.runs}
							chapters={chapters}
							onSelect={onSelect}
						/>
					),
				)}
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
								chapters={chapters}
								onBack={() => setRunId(null)}
							/>
						) : (
							<RunList
								key={`${selectedChapter} ${stage}`}
								workId={workId}
								chapterId={selectedChapter || undefined}
								stage={stage || undefined}
								chapters={chapters}
								onSelect={setRunId}
							/>
						)}
					</>
				) : null}
			</section>
		</Drawer>
	)
}
