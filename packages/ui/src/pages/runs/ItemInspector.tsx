import { BookOpen, Copy, Ellipsis, RefreshCw, SquarePen } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
	Collapse,
	Details,
	Dropdown,
	ErrorNotice,
	LoadingState,
	Modal,
	useToast,
} from '../../components'
import { useRegenerate } from '../../components/regenerate/useRegenerate'
import { formatErrorText, humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import {
	AuditView,
	OperationResult,
	setInspectorChapterOrder,
	setInspectorWorkId,
} from './InspectorResults'
import styles from './Runs.module.css'
import { FlowChip, StatusIcon } from './StatusMark'
import {
	eventErrorMessage,
	eventKindLabel,
	eventText,
	formatClock,
	formatDurationMs,
	formatMetaTime,
	formatTokens,
	operationLabel,
} from './traceText'
import type { ItemDetail, RunDetail, TraceImage } from './useWorkflows'

const t = scoped('runs')

/**
 * 条目详情（检查器）的内容：头部（标题 + 状态 Chip + 时间/耗时 +
 * 一条上下文链接 + ⋯ 菜单）→ 当前结果卡 → 尝试记录（1 次尝试给
 * 一行统计，多次给折叠列表）→ 技术详情（事件日志 + 原始 JSON，
 * 默认折叠在页面最底部）。错误消息在尝试顶部以平实句子出现。
 */

function resourceUrl(cachePath: string): string {
	return window.novelive.resourceUrl(cachePath)
}

/** 一轮的候选图：审核结论逐张对应（auditRunId → audit）。 */
function RoundImages({
	images,
	onPreview,
}: {
	images: readonly TraceImage[]
	onPreview(image: TraceImage): void
}) {
	return (
		<ul className={styles.roundImages}>
			{images.map((image) => (
				<li key={`${image.round}-${image.index}`}>
					{image.cachePath ? (
						<button
							type="button"
							className={styles.roundImage}
							onClick={() => onPreview(image)}
							aria-label={t('第 {{index}} 张候选', { index: image.index + 1 })}
						>
							<img src={resourceUrl(image.cachePath)} alt="" loading="lazy" />
						</button>
					) : (
						<span className={styles.roundImageEmpty}>{t('图片已被清理')}</span>
					)}
					{image.audit ? <AuditView audit={image.audit} /> : null}
				</li>
			))}
		</ul>
	)
}

/** 一轮的聚合统计句：轮次 · 工具调用 · 校验退回 · tokens · 耗时（只写有值的）。 */
function attemptStatsText(run: RunDetail): string {
	const parts: string[] = []
	if (run.stats.turns > 0)
		parts.push(t('{{count}} 轮', { count: run.stats.turns }))
	if (run.stats.toolCalls > 0)
		parts.push(t('{{count}} 次工具调用', { count: run.stats.toolCalls }))
	if (run.stats.verifyRejections > 0)
		parts.push(
			t('校验退回 {{count}} 次', { count: run.stats.verifyRejections }),
		)
	const input = run.summary.usage?.input ?? 0
	const output = run.summary.usage?.output ?? 0
	if (input > 0 || output > 0)
		parts.push(
			t('输入 {{input}} / 输出 {{output}}', {
				input: formatTokens(input),
				output: formatTokens(output),
			}),
		)
	const duration =
		run.summary.endedAt !== null && run.summary.endedAt >= run.summary.startedAt
			? formatDurationMs(run.summary.endedAt - run.summary.startedAt)
			: ''
	if (duration) parts.push(duration)
	return parts.join(' · ')
}

/**
 * 失败尝试的可读错误句：error 事件的消息优先——机器串（[code] … 前缀的
 * 英文分类消息）走 humanizeError 换成本地化文案，原文不进正文；
 * reason 里的事件种类字面量（verify_rejected 等）换成本地化句子，
 * verify error: 前缀剥掉，其余的机器 reason（matching_result 等）不上屏。
 */
function failureText(run: RunDetail): string {
	for (const event of run.events) {
		if (event.kind !== 'error') continue
		const message = eventErrorMessage(event.payload)
		if (!message) continue
		// 机器分类串（[code] … 前缀的英文消息）走本地化改写，
		// 其余原文原样上屏——但整条混入中文标点的英文错误不再透出。
		if (/^\[[a-z_]+\] /i.test(message))
			return formatErrorText(humanizeError(new Error(message)))
		return message
	}
	const reason = run.summary.reason ?? ''
	if (!reason) return ''
	if (reason === 'verify_rejected') return t('校验没有通过这次的提交。')
	if (reason.startsWith('verify error: '))
		return t('校验出错：{{message}}', { message: reason.slice(14) })
	// reason 里带 CJK 字符才是创作者可读的本地化文案；
	// 纯 ASCII 的机器 reason（matching_result 等）不上屏。
	if (/[　-鿿]/.test(reason)) return reason
	return ''
}

/** 事件日志：技术详情折叠区内部的一段，单列事件种类与可读文案。 */
function EventLog({ run }: { run: RunDetail }) {
	if (run.events.length === 0) return null
	return (
		<div className={styles.eventLog}>
			<span className={styles.eventLogLabel}>{t('事件日志')}</span>
			<ol className={styles.eventList}>
				{run.events.map((event) => (
					<li className={styles.eventRow} key={event.seq}>
						<span className={styles.eventKind}>
							{eventKindLabel(event.kind)}
						</span>
						<span className={styles.eventText}>{eventText(event)}</span>
					</li>
				))}
			</ol>
		</div>
	)
}

/**
 * 一次尝试：Collapse 行（操作名 · 第 N 次 + 状态图标 + 时间 + 耗时）。
 * 展开后依次是错误句（失败时）/ 结果视图 / 一句统计 / 事件日志。
 * 多次尝试才进折叠列表；单次尝试在 Inspector 顶部单行统计呈现。
 */
function AttemptRow({
	run,
	ordinal,
	round,
	open,
	onToggle,
	extra,
	item,
	sourceImage,
	workId,
	images,
	onPreviewImage,
}: {
	run: RunDetail
	/** 同一提示词、同一轮之内的序号（画面提示词 · 第 1 次）。 */
	ordinal: number
	round?: number
	open: boolean
	onToggle(): void
	/** 绘制轮次：该次提示词产出的候选大图与逐张审核结论。 */
	extra?: ReactNode
	item: ItemDetail['item']
	sourceImage: string | null
	workId: string
	images: readonly TraceImage[]
	onPreviewImage(image: TraceImage): void
}) {
	const duration =
		run.summary.endedAt !== null && run.summary.endedAt >= run.summary.startedAt
			? formatDurationMs(run.summary.endedAt - run.summary.startedAt)
			: ''
	const stats = attemptStatsText(run)
	const failure =
		run.summary.status !== 'ok' && run.summary.status !== 'running'
			? failureText(run)
			: ''
	return (
		<li>
			<button
				type="button"
				className={styles.attemptHead}
				aria-expanded={open}
				onClick={onToggle}
			>
				<StatusIcon status={run.summary.status} size={14} />
				<span className={styles.attemptTitle}>
					{operationLabel(run.summary.promptId)}
					{t(' · 第 {{count}} 次', { count: ordinal })}
					{round !== undefined ? t(' · 第 {{round}} 轮', { round }) : null}
				</span>
				<span className={styles.attemptMeta}>
					<time dateTime={new Date(run.summary.startedAt).toISOString()}>
						{formatClock(run.summary.startedAt)}
					</time>
					{duration ? <span>{duration}</span> : null}
				</span>
			</button>
			<Collapse open={open}>
				<div className={styles.attemptBody}>
					{failure ? <p className={styles.attemptError}>{failure}</p> : null}
					{run.result !== undefined ? (
						<OperationResult
							operation={run.summary.promptId}
							result={run.result}
							item={item}
							sourceImage={sourceImage}
							workId={workId}
							images={images}
							onPreviewImage={onPreviewImage}
						/>
					) : null}
					{extra}
					{stats ? <p className={styles.attemptStats}>{stats}</p> : null}
				</div>
			</Collapse>
		</li>
	)
}

/**
 * 尝试记录：1 次尝试给单行统计（不套折叠），多次给 Collapse 列表，
 * 最新一次默认展开，其余收起。
 * 序号按（提示词 + 轮次）分组各自数：画面提示词 · 第 1 次 / 审核画面 · 第 2 次。
 */
function AttemptHistory({
	runs,
	roundOf,
	extra,
	item,
	sourceImage,
	workId,
	images,
	onPreviewImage,
}: {
	runs: readonly RunDetail[]
	roundOf?(run: RunDetail): number | undefined
	extra?(run: RunDetail): ReactNode
	item: ItemDetail['item']
	sourceImage: string | null
	workId: string
	images: readonly TraceImage[]
	onPreviewImage(image: TraceImage): void
}) {
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
	// 顶部已展示最新结果时，只有失败的最新尝试默认展开，避免在底部重复铺一张完全一样的结果卡。
	const latestRun = runs[runs.length - 1]
	const autoExpandId =
		latestRun && latestRun.summary.status !== 'ok'
			? latestRun.summary.runId
			: undefined
	const expandedFor = (runId: string): boolean =>
		open.has(runId) || (runId === autoExpandId && !closed.has(runId))
	const toggle = (runId: string) => {
		if (expandedFor(runId)) {
			setOpen((current) => {
				if (!current.has(runId)) return current
				const next = new Set(current)
				next.delete(runId)
				return next
			})
			setClosed((current) => new Set(current).add(runId))
		} else {
			setOpen((current) => new Set(current).add(runId))
			setClosed((current) => {
				if (!current.has(runId)) return current
				const next = new Set(current)
				next.delete(runId)
				return next
			})
		}
	}

	// 序号在（promptId + round）组内数：绘制条目里画家与审核各自的第 N 次。
	const ordinals = new Map<string, number>()
	const ordinalOf = (run: RunDetail): number => {
		const key = `${run.summary.promptId}#${roundOf?.(run) ?? ''}`
		const next = (ordinals.get(key) ?? 0) + 1
		ordinals.set(key, next)
		return next
	}

	// 单次尝试：小节标签在上、一行统计在下，与多尝试折叠区同一截面形态。
	if (runs.length === 1) {
		const run = runs[0]
		const stats = attemptStatsText(run)
		return (
			<section aria-label={t('尝试记录')}>
				<h3 className={`label-caps label-caps-zh ${styles.sectionLabel}`}>
					{t('尝试记录')}
				</h3>
				<p className={styles.singleAttemptStats}>
					{t('{{count}} 次尝试', { count: 1 })}
					{stats ? ` · ${stats}` : ''}
				</p>
			</section>
		)
	}

	return (
		<section aria-label={t('尝试记录')}>
			<h3 className={`label-caps label-caps-zh ${styles.sectionLabel}`}>
				{t('尝试记录')}
			</h3>
			<ol className={styles.attemptList}>
				{runs.map((run) => (
					<AttemptRow
						key={run.summary.runId}
						run={run}
						ordinal={ordinalOf(run)}
						round={roundOf?.(run)}
						open={expandedFor(run.summary.runId)}
						onToggle={() => toggle(run.summary.runId)}
						extra={extra?.(run)}
						item={item}
						sourceImage={sourceImage}
						workId={workId}
						images={images}
						onPreviewImage={onPreviewImage}
					/>
				))}
			</ol>
		</section>
	)
}

/**
 * 绘制条目的尝试记录：候选大图与逐张审核结论并入产出它们的画家尝试
 * （第 N 个画家 run ≈ 第 N 轮，时间序对齐）；没有图像记录时退回普通时间线。
 */
function DrawAttempts({
	detail,
	item,
	sourceImage,
	workId,
	onPreview,
	onPreviewImage,
}: {
	detail: ItemDetail
	item: ItemDetail['item']
	sourceImage: string | null
	workId: string
	onPreview(image: TraceImage): void
	onPreviewImage(image: TraceImage): void
}) {
	const rounds = new Map<number, TraceImage[]>()
	for (const image of detail.images) {
		const bucket = rounds.get(image.round) ?? []
		bucket.push(image)
		rounds.set(image.round, bucket)
	}
	const painterRounds = new Map<string, number>()
	let painterIndex = 0
	const orderedRounds = [...rounds.keys()].sort((a, b) => a - b)
	for (const run of detail.runs) {
		if (run.summary.promptId !== 'art.painter') continue
		painterRounds.set(run.summary.runId, orderedRounds[painterIndex])
		painterIndex += 1
	}
	const roundOf = (run: RunDetail): number | undefined =>
		run.summary.promptId === 'art.painter'
			? painterRounds.get(run.summary.runId)
			: undefined
	if (rounds.size === 0)
		return (
			<AttemptHistory
				runs={detail.runs}
				item={item}
				sourceImage={sourceImage}
				workId={workId}
				images={detail.images}
				onPreviewImage={onPreviewImage}
			/>
		)
	return (
		<AttemptHistory
			runs={detail.runs}
			roundOf={roundOf}
			item={item}
			sourceImage={sourceImage}
			workId={workId}
			images={detail.images}
			onPreviewImage={onPreviewImage}
			extra={(run) => {
				const round = roundOf(run)
				const images = round !== undefined ? rounds.get(round) : undefined
				return images ? (
					<RoundImages images={images} onPreview={onPreview} />
				) : null
			}}
		/>
	)
}

export function ItemInspector({
	workId,
	detail,
	missing,
	failure,
	loaded,
	title,
	chapterOrder,
	onActionDone,
	openAgent,
}: {
	workId: string
	detail: ItemDetail | undefined
	missing: boolean
	failure: { message: string; detail?: string } | undefined
	loaded: boolean
	/** 顶部标题（条目名 + 类型标签），缺省用 operation 标签。 */
	title?: string
	/** 章节序号表：出处芯片排序与 `第 N 章` 标签共用。 */
	chapterOrder?: ReadonlyMap<string, number>
	onActionDone(): void
	openAgent?(sessionId: string): void
}) {
	const toast = useToast()
	const [copied, setCopied] = useState(false)
	const [preview, setPreview] = useState<TraceImage | null>(null)
	const [actionError, setActionError] = useState<string>()

	const regenerate = useRegenerate({
		workId,
		onApplied: () => {
			onActionDone()
		},
		onError: (cause) => {
			setActionError(formatErrorText(humanizeError(cause)))
		},
	})

	const isDrawItem =
		detail !== undefined &&
		(detail.item.operation === 'art.painter' ||
			detail.item.operation.startsWith('art.') ||
			detail.images.length > 0)
	const isCandidate = useMemo(() => {
		const assetId = detail?.item.subject.assetId
		if (!assetId) return false
		// 候选素材 id 形为 <characterId>/<costumeId>/<candidateId>
		return assetId.split('/').length === 3
	}, [detail])

	const detailJson = useMemo(() => {
		if (!detail) return ''
		return JSON.stringify(
			{
				itemKey: detail.item.itemKey,
				operation: detail.item.operation,
				runs: detail.runs.map((run) => ({
					runId: run.summary.runId,
					workflowId: run.summary.workflowId,
					promptId: run.summary.promptId,
					promptVersion: run.summary.promptVersion,
					model: run.summary.model,
					status: run.summary.status,
					...(run.result !== undefined ? { result: run.result } : {}),
					...(run.unresolved !== undefined
						? { unresolved: run.unresolved }
						: {}),
				})),
			},
			null,
			2,
		)
	}, [detail])

	const assetId = detail?.item.subject.assetId ?? null
	const chapterId = detail?.item.subject.chapterId ?? null
	const sceneId = detail?.item.subject.sceneId ?? null
	const sessionId = detail?.item.subject.sessionId ?? null
	const names = detail?.item.subject.names.filter(Boolean) ?? []

	// 候选素材 id 形为 <characterId>/<costumeId>/<candidateId>。重画必须在
	// 工作台写修改意见——重画命令的 note 必填，会写进意见时间线并逐字喂给
	// 图片模型，不能在这里塞一句随界面语言变化的占位文案。重画语义属于
	// 工作台，这里只保留「去视觉设定」深链（见下方动作区）。
	const isWorkbenchCandidate = isCandidate

	const menuItems = [
		{
			label: copied ? t('已复制') : t('复制详情'),
			icon: Copy,
			onSelect: () => {
				void navigator.clipboard.writeText(detailJson).then(() => {
					setCopied(true)
					toast(t('已复制'), Copy)
				})
			},
		},
		...(sessionId && openAgent
			? [
					{
						label: t('打开对话'),
						icon: BookOpen,
						onSelect: () => openAgent(sessionId),
					},
				]
			: []),
	]

	if (!loaded && !detail) return <LoadingState text={t('正在读取详情…')} />
	if (failure && !detail)
		return (
			<ErrorNotice
				message={t('无法读取详情，请重试。')}
				detail={failure.detail ?? failure.message}
			/>
		)
	if (missing) return <ErrorNotice message={t('这一条目的详情已经不存在。')} />
	if (!detail) return null

	// 出处引用芯片的浮层需要 workId、出处排序需要章节序号表：
	// 在渲染结果视图前注入到 InspectorResults。
	setInspectorWorkId(workId)
	setInspectorChapterOrder(chapterOrder)

	const itemDuration = formatDurationMs(detail.item.activeMs)
	// meta 行：今天只留 HH:mm（不写年份），段间统一 ` · ` 分隔。
	const metaParts = [
		formatMetaTime(detail.item.startedAt),
		itemDuration ? t('用时 {{duration}}', { duration: itemDuration }) : '',
		detail.item.usage
			? t('输入 {{input}} / 输出 {{output}}', {
					input: formatTokens(detail.item.usage.input),
					output: formatTokens(detail.item.usage.output),
				})
			: '',
	].filter(Boolean)
	const latestRun = detail.runs[detail.runs.length - 1]
	const heading = title || operationLabel(detail.item.operation)

	/** 上下文链接：按条目类型给一条最相关的深链。 */
	const contextLink = (() => {
		if (isWorkbenchCandidate)
			return {
				to: workRoute('visual', workId),
				label: t('去视觉设定'),
				icon: BookOpen,
			}
		if (sceneId && chapterId)
			return {
				to: `${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}&sceneId=${encodeURIComponent(sceneId)}`,
				label: t('在编辑器中打开'),
				icon: SquarePen,
			}
		if (!sceneId && names.length > 0 && !isDrawItem)
			return {
				to: workRoute('bible', workId),
				label: t('在设定集中查看'),
				icon: BookOpen,
			}
		return null
	})()

	return (
		<div className={styles.inspectorBody}>
			{/* 头部：标题 + 状态 Chip + 时间/耗时 + 上下文链接 + ⋯ 菜单 */}
			<header className={styles.inspectorHead}>
				<div className={styles.inspectorTitle}>
					<h2 className={styles.inspectorName}>{heading}</h2>
					<div className={styles.inspectorMeta}>
						<FlowChip status={detail.item.status} />
						<time dateTime={new Date(detail.item.startedAt).toISOString()}>
							{metaParts.join(' · ')}
						</time>
						{detail.item.reused ? (
							<span className={styles.reusedTag}>{t('复用结果')}</span>
						) : null}
					</div>
				</div>
				{contextLink ? (
					<Link className={styles.contextLink} to={contextLink.to}>
						{contextLink.icon ? (
							<contextLink.icon
								aria-hidden="true"
								size={13}
								strokeWidth={1.8}
							/>
						) : null}
						{contextLink.label}
					</Link>
				) : null}
				<Dropdown
					label={t('更多')}
					className={`nl-icon-btn ${styles.dropdownIcon}`}
					trigger={<Ellipsis aria-hidden="true" size={16} strokeWidth={1.8} />}
					items={menuItems}
				/>
			</header>

			{actionError ? (
				<ErrorNotice
					message={actionError}
					onDismiss={() => setActionError(undefined)}
				/>
			) : null}

			{/* 条目级介入动作：按类型各归其位，主行动作 + ⋯ 菜单 */}
			<div className={styles.drawerActions}>
				{isDrawItem && assetId && !isCandidate ? (
					<Dropdown
						label={t('重绘')}
						className="nl-btn nl-btn-ghost"
						trigger={
							<>
								<RefreshCw aria-hidden="true" size={13} strokeWidth={1.8} />
								{t('重绘')}
							</>
						}
						items={regenerate.menuItems({
							assetId,
							label: names.join(' · ') || t('这张图片'),
						})}
					/>
				) : null}
			</div>

			{/* 当前结果先行：筛选 → 源图 + 判定；绘制 → 当前图；文本 → 最新一次的结果视图 */}
			{detail.sourceImage ? (
				<img
					className={styles.sourceImage}
					src={resourceUrl(detail.sourceImage)}
					alt={t('源图')}
				/>
			) : null}
			{isDrawItem && detail.currentImage ? (
				<button
					type="button"
					className={styles.currentImage}
					onClick={() =>
						setPreview({
							round: 0,
							index: 0,
							cachePath: detail.currentImage,
							at: detail.item.startedAt,
							auditRunId: null,
							audit: null,
						})
					}
					aria-label={t('当前结果')}
				>
					<img
						src={resourceUrl(detail.currentImage)}
						alt={t('当前结果')}
						loading="lazy"
					/>
				</button>
			) : null}
			{!isDrawItem &&
			latestRun?.result !== undefined &&
			!(detail.item.status !== 'done' && detail.item.status !== 'running') ? (
				<OperationResult
					operation={latestRun.summary.promptId}
					result={latestRun.result}
					item={detail.item}
					sourceImage={detail.sourceImage}
					workId={workId}
					images={detail.images}
					onPreviewImage={setPreview}
				/>
			) : null}

			{isDrawItem ? (
				<DrawAttempts
					detail={detail}
					item={detail.item}
					sourceImage={detail.sourceImage}
					workId={workId}
					onPreview={setPreview}
					onPreviewImage={setPreview}
				/>
			) : (
				<AttemptHistory
					runs={detail.runs}
					item={detail.item}
					sourceImage={detail.sourceImage}
					workId={workId}
					images={detail.images}
					onPreviewImage={setPreview}
				/>
			)}

			{/* 技术详情：单份事件日志 + 原始 JSON，默认折叠在页面最底部 */}
			<Details summary={t('技术详情')} className={styles.technicalDetails}>
				{detail.runs.map((run) => (
					<EventLog key={run.summary.runId} run={run} />
				))}
				{detailJson ? <pre className={styles.mono}>{detailJson}</pre> : null}
			</Details>

			{/* 图片预览：复用控件库 Modal 的灯箱形态 */}
			<Modal
				open={preview !== null}
				title={
					preview
						? preview.round === 0
							? t('当前结果')
							: t('第 {{round}} 轮 · 第 {{index}} 张', {
									round: preview.round,
									index: preview.index + 1,
								})
						: ''
				}
				onClose={() => setPreview(null)}
				width={720}
			>
				{preview?.cachePath ? (
					<div>
						<img
							src={resourceUrl(preview.cachePath)}
							alt=""
							style={{ width: '100%', borderRadius: 'var(--radius-card)' }}
						/>
						{preview.audit ? <AuditView audit={preview.audit} /> : null}
					</div>
				) : null}
			</Modal>
			{regenerate.modals}
		</div>
	)
}
