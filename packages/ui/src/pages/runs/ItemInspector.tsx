import type { CommandInput } from '@novelive/creator/contract'
import { BookOpen, Copy, Ellipsis, RefreshCw, SquarePen } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
	Button,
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
import { AuditView, OperationResult } from './InspectorResults'
import styles from './Runs.module.css'
import { FlowChip, StatusIcon } from './StatusMark'
import {
	eventErrorMessage,
	eventKindLabel,
	eventText,
	formatDurationMs,
	formatTime,
	formatTokens,
	operationLabel,
} from './traceText'
import type { ItemDetail, RunDetail, TraceImage } from './useWorkflows'

const t = scoped('runs')

/**
 * 条目抽屉的内容：状态行 + 介入动作、当前结果（图 / 判定 / 最新文本）、
 * 尝试记录（每次尝试一条 Collapse 行，最新展开）。错误消息在尝试顶部
 * 以平实句子出现，不只一句「发生错误」。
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

/** 一次尝试的聚合统计句：轮次 · 工具调用 · 校验退回 · tokens · 耗时（只写有值的）。 */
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
		if (/^\[[a-z_]+\] /i.test(message))
			return formatErrorText(humanizeError(new Error(message)))
		return message
	}
	const reason = run.summary.reason ?? ''
	if (!reason) return ''
	if (reason === 'verify_rejected') return t('校验没有通过这次的提交。')
	if (reason.startsWith('verify error: '))
		return t('校验出错：{{message}}', { message: reason.slice(14) })
	if (/[\u3000-\u30ff\u3400-\u9fff]/.test(reason)) return reason
	return ''
}

function EventLog({ run }: { run: RunDetail }) {
	if (run.events.length === 0) return null
	return (
		<Details summary={t('事件日志')}>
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
		</Details>
	)
}

/**
 * 一次尝试：Collapse 行（操作名 · 第 N 次 + 状态图标 + 时间 + 耗时）。
 * 展开后依次是错误句（失败时）/ 结果视图 / 一句统计 / 事件日志与原始数据。
 */
function AttemptRow({
	run,
	ordinal,
	round,
	open,
	onToggle,
	extra,
}: {
	run: RunDetail
	/** 同一提示词、同一轮之内的序号（画面提示词 · 第 1 次）。 */
	ordinal: number
	round?: number
	open: boolean
	onToggle(): void
	/** 绘制轮次：该次提示词产出的候选大图与逐张审核结论。 */
	extra?: ReactNode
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
						{formatTime(run.summary.startedAt)}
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
						/>
					) : null}
					{extra}
					{stats ? <p className={styles.attemptStats}>{stats}</p> : null}
					<EventLog run={run} />
				</div>
			</Collapse>
		</li>
	)
}

/**
 * 尝试记录：每次尝试一条 Collapse 行，最新一次默认展开，其余收起。
 * 序号按（提示词 + 轮次）分组各自数：画面提示词 · 第 1 次 / 审核画面 · 第 2 次。
 */
function AttemptHistory({
	runs,
	roundOf,
	extra,
}: {
	runs: readonly RunDetail[]
	roundOf?(run: RunDetail): number | undefined
	extra?(run: RunDetail): ReactNode
}) {
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
	const [closed, setClosed] = useState<ReadonlySet<string>>(new Set())
	const latest = runs[runs.length - 1]?.summary.runId
	const expandedFor = (runId: string): boolean =>
		open.has(runId) || (runId === latest && !closed.has(runId))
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
	onPreview,
}: {
	detail: ItemDetail
	onPreview(image: TraceImage): void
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
	if (rounds.size === 0) return <AttemptHistory runs={detail.runs} />
	return (
		<AttemptHistory
			runs={detail.runs}
			roundOf={roundOf}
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
	onActionDone,
	openAgent,
}: {
	workId: string
	detail: ItemDetail | undefined
	missing: boolean
	failure: { message: string; detail?: string } | undefined
	loaded: boolean
	onActionDone(): void
	openAgent?(sessionId: string): void
}) {
	const toast = useToast()
	const [copied, setCopied] = useState(false)
	const [preview, setPreview] = useState<TraceImage | null>(null)
	const [actionError, setActionError] = useState<string>()
	const [pending, setPending] = useState(false)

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

	async function runAction(
		command: 'production.regenerateCandidates',
		input: CommandInput<'production.regenerateCandidates'>,
		done: string,
	) {
		if (pending) return
		setPending(true)
		setActionError(undefined)
		try {
			await window.novelive.call(command, input).promise
			toast(done, RefreshCw)
			onActionDone()
		} catch (cause) {
			setActionError(formatErrorText(humanizeError(cause)))
		} finally {
			setPending(false)
		}
	}

	const assetId = detail?.item.subject.assetId ?? null
	const chapterId = detail?.item.subject.chapterId ?? null
	const sceneId = detail?.item.subject.sceneId ?? null
	const sessionId = detail?.item.subject.sessionId ?? null
	const names = detail?.item.subject.names.filter(Boolean) ?? []

	const candidateParts = assetId?.split('/') ?? []
	const regenerateCandidateInput =
		isCandidate && candidateParts.length === 3
			? {
					workId,
					characterId: candidateParts[0],
					costumeId: candidateParts[1],
					candidateId: candidateParts[2],
				}
			: null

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

	const itemDuration = formatDurationMs(detail.item.activeMs)
	const latestRun = detail.runs[detail.runs.length - 1]

	return (
		<div className={styles.drawerBody}>
			<div className={styles.drawerMeta}>
				<FlowChip status={detail.item.status} />
				<time dateTime={new Date(detail.item.startedAt).toISOString()}>
					{formatTime(detail.item.startedAt)}
				</time>
				{itemDuration ? <span>{itemDuration}</span> : null}
				{detail.item.reused ? (
					<span className={styles.reusedTag}>{t('复用结果')}</span>
				) : null}
			</div>

			{/* 条目级介入动作：按类型各归其位，主行动作 + ⋯ 菜单 */}
			<div className={styles.drawerActions}>
				{regenerateCandidateInput ? (
					<Button
						variant="secondary"
						size="sm"
						icon={RefreshCw}
						disabled={pending}
						onClick={() =>
							void runAction(
								'production.regenerateCandidates',
								regenerateCandidateInput,
								t('已排队重新生成'),
							)
						}
					>
						{t('重新生成这张')}
					</Button>
				) : null}
				{regenerateCandidateInput ? (
					<Link
						className="nl-btn nl-btn-ghost"
						to={workRoute('confirmVisual', workId)}
					>
						{t('去确认主视觉')}
					</Link>
				) : null}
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
				{sceneId && chapterId ? (
					<Link
						className="nl-btn nl-btn-ghost"
						to={`${workRoute('editor', workId)}?chapterId=${encodeURIComponent(chapterId)}&sceneId=${encodeURIComponent(sceneId)}`}
					>
						<SquarePen aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('在编辑器中打开这一场景')}
					</Link>
				) : null}
				{!sceneId && names.length > 0 && !isDrawItem ? (
					<Link className="nl-btn nl-btn-ghost" to={workRoute('bible', workId)}>
						<BookOpen aria-hidden="true" size={13} strokeWidth={1.8} />
						{t('在设定集中查看')}
					</Link>
				) : null}
				{sessionId && openAgent ? (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => openAgent(sessionId)}
					>
						{t('打开对话')}
					</Button>
				) : null}
				<Dropdown
					label={t('更多')}
					className={`nl-icon-btn ${styles.dropdownIcon}`}
					trigger={<Ellipsis aria-hidden="true" size={16} strokeWidth={1.8} />}
					items={menuItems}
				/>
			</div>
			{actionError ? (
				<ErrorNotice
					message={actionError}
					onDismiss={() => setActionError(undefined)}
				/>
			) : null}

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
				/>
			) : null}

			{isDrawItem ? (
				<DrawAttempts detail={detail} onPreview={setPreview} />
			) : (
				<AttemptHistory runs={detail.runs} />
			)}
			{detailJson ? (
				<Details summary={t('原始数据')}>
					<pre className={styles.mono}>{detailJson}</pre>
				</Details>
			) : null}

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
							style={{ width: '100%', borderRadius: 'var(--radius-lg)' }}
						/>
						{preview.audit ? <AuditView audit={preview.audit} /> : null}
					</div>
				) : null}
			</Modal>
			{regenerate.modals}
		</div>
	)
}
