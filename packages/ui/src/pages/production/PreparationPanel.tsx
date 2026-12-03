import type {
	PreparationSnapshot,
	PreparationSpend,
	PreparationStage,
} from '@novelive/creator/contract'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ProgressBar, Spinner } from '../../components'
import { formatCost } from '../../format/cost'
import { humanizeError } from '../../format/errors'
import { i18n, scoped } from '../../i18n'
import { workRoute } from '../../routes/production'
import { useWorkProduction } from '../work/WorkProduction'
import styles from './PreparationPanel.module.css'
import { queuePreparationStageName } from './preparationStageSummary'

const t = scoped('production')

/** Blocked 状态的实话与去向：深链指向阻塞方需要创作者处理的那个页面。 */
export function blockedCopy(blocked: {
	kind: 'earlier-volume' | 'visual-owner'
	workId: string
	label?: string
}): { text: string; route: string } {
	if (blocked.kind === 'visual-owner')
		return {
			text: t('正在等待《{{label}}》确认角色设定和主视觉。', {
				label: blocked.label ?? '',
			}),
			route: workRoute('confirmVisual', blocked.workId),
		}
	// 没有自动续跑：准备任务在阻塞处结束，创作者必须自己推进前卷再回到这里。
	return {
		text: t(
			'需要先继续制作{{label}}，完成后回到这里点「继续准备」。制作不会自动继续。',
			{ label: blocked.label ?? '' },
		),
		route: workRoute('production', blocked.workId),
	}
}

/** 阶段名：与 docs/creation-pipeline.md §1 的步骤一一对应。 */
export const preparationStageName = queuePreparationStageName

function formatElapsed(ms: number): string {
	const minutes = Math.floor(ms / 60_000)
	if (minutes < 1)
		return t('{{count}} 秒', { count: Math.max(1, Math.round(ms / 1000)) })
	if (minutes < 60) return t('{{count}} 分钟', { count: minutes })
	return t('{{hours}} 小时 {{minutes}} 分钟', {
		hours: Math.floor(minutes / 60),
		minutes: minutes % 60,
	})
}

const formatInt = (value: number) =>
	new Intl.NumberFormat(i18n.language).format(value)

/** 阶段花费行：真实 usage 数据，token / 图片 / 参考价各自独立，未定价不报 0。 */
export function formatSpend(spend: PreparationSpend): string {
	const parts: string[] = []
	if (spend.inputTokens > 0 || spend.outputTokens > 0)
		parts.push(
			t('输入 {{input}} · 输出 {{output}}', {
				input: formatInt(spend.inputTokens),
				output: formatInt(spend.outputTokens),
			}),
		)
	if (spend.images > 0) parts.push(t('{{count}} 张图', { count: spend.images }))
	if (spend.referenceCostUsd !== null && spend.referenceCostUsd > 0)
		parts.push(t('参考 {{cost}}', { cost: formatCost(spend.referenceCostUsd) }))
	return parts.join(' · ')
}

/** 准备阶段聚合花费（各阶段求和）；无任何花费返回 undefined。 */
export function totalSpend(
	stages: readonly PreparationStage[],
): PreparationSpend | undefined {
	if (!stages.length) return undefined
	const sum: PreparationSpend = {
		inputTokens: 0,
		outputTokens: 0,
		images: 0,
		referenceCostUsd: null,
	}
	for (const stage of stages) {
		sum.inputTokens += stage.spend.inputTokens
		sum.outputTokens += stage.spend.outputTokens
		sum.images += stage.spend.images
		if (stage.spend.referenceCostUsd !== null)
			sum.referenceCostUsd =
				(sum.referenceCostUsd ?? 0) + stage.spend.referenceCostUsd
	}
	if (
		sum.inputTokens === 0 &&
		sum.outputTokens === 0 &&
		sum.images === 0 &&
		!sum.referenceCostUsd
	)
		return undefined
	return sum
}

function StageRow({ stage, now }: { stage: PreparationStage; now: number }) {
	const elapsed = stage.startedAt
		? Math.max(0, (stage.endedAt ?? now) - stage.startedAt)
		: undefined
	const spend = formatSpend(stage.spend)
	return (
		<li className={styles.stage} data-tone={stage.status}>
			<div className={styles.stageHead}>
				<span className={styles.stageName}>
					{stage.status === 'running' ? (
						<Spinner size={12} />
					) : stage.status === 'failed' ? (
						<AlertTriangle aria-hidden="true" size={13} strokeWidth={1.8} />
					) : null}
					{t(preparationStageName[stage.id])}
				</span>
				<span className={styles.stageMeta}>
					{stage.status === 'skipped' ? (
						<span className={styles.stageCount}>{t('已跳过')}</span>
					) : (
						<span className={styles.stageCount}>
							{stage.total > 0
								? t('{{done}} / {{total}}', {
										done: stage.done,
										total: stage.total,
									})
								: t('{{done}} 项', { done: stage.done })}
						</span>
					)}
					{stage.failures > 0 && (
						<span className={styles.stageFailures}>
							{t('{{count}} 项失败', { count: stage.failures })}
						</span>
					)}
					{elapsed !== undefined && elapsed > 1000 && (
						<span className={styles.stageElapsed}>
							{formatElapsed(elapsed)}
						</span>
					)}
				</span>
			</div>
			{stage.status === 'running' && stage.total > 0 && (
				<ProgressBar
					value={stage.done / stage.total}
					height={4}
					active
					label={t(preparationStageName[stage.id])}
				/>
			)}
			{stage.status === 'running' && stage.currentLabel ? (
				<p className={styles.stageCurrent}>
					{t('正在处理：{{label}}', { label: stage.currentLabel })}
				</p>
			) : null}
			{spend ? <p className={styles.stageSpend}>{spend}</p> : null}
		</li>
	)
}

/** 停止原因文案：crash / user 各自一句实话；failed 走错误正文。 */
export function preparationNotice(
	preparation: PreparationSnapshot,
): string | undefined {
	if (preparation.status !== 'stopped') return undefined
	return preparation.stopReason === 'crashed'
		? t('上次异常退出，准备已中断')
		: t('准备已停止')
}

export function PreparationPanel({ compact = false }: { compact?: boolean }) {
	const { snapshot } = useWorkProduction()
	const { preparation } = snapshot
	const [, setTick] = useState(0)
	const running = preparation?.status === 'running'
	// 进行中的阶段每秒刷新一次已用时间；不动的时候不空转渲染。
	useEffect(() => {
		if (!running) return
		const timer = window.setInterval(() => setTick((n) => n + 1), 1000)
		return () => window.clearInterval(timer)
	}, [running])
	if (!preparation) return null
	if (preparation.status === 'done' && !totalSpend(preparation.stages))
		return null
	const now = Date.now()
	const notice = preparationNotice(preparation)
	const failure =
		preparation.status === 'failed' && preparation.error
			? humanizeError(preparation.error)
			: undefined
	const spend =
		preparation.status === 'done' ? totalSpend(preparation.stages) : undefined
	const title = running
		? t('正在准备制作')
		: preparation.status === 'stopped'
			? t('准备已停止')
			: preparation.status === 'failed'
				? t('准备未完成')
				: preparation.status === 'blocked'
					? t('准备被卡住')
					: t('准备花费')

	if (compact) {
		const active = preparation.stages.find(
			(stage) => stage.status === 'running',
		)
		const aggregate = preparation.stages.reduce(
			(acc, stage) => ({
				done: acc.done + stage.done,
				total: acc.total + stage.total,
			}),
			{ done: 0, total: 0 },
		)
		return (
			<div className={`${styles.panel} ${styles.compact}`}>
				<div className={styles.compactRow}>
					<span className={styles.compactTitle}>
						{running && <Spinner size={12} />}
						{title}
						{active && active.total > 0 ? (
							<span className={styles.compactDetail}>
								{t('{{stage}} {{done}} / {{total}}', {
									stage: t(preparationStageName[active.id]),
									done: active.done,
									total: active.total,
								})}
							</span>
						) : null}
					</span>
					{running && aggregate.total > 0 && (
						<span className={styles.compactBar}>
							<ProgressBar
								value={aggregate.done / aggregate.total}
								height={4}
								active
								label={t('准备进度')}
							/>
						</span>
					)}
					{failure ? (
						// 紧凑版同样给出路：失败后到制作面板按「继续准备」续跑。
						<span className={styles.compactError}>
							{t('{{message}} 到制作面板点「继续准备」重试。', {
								message: failure.hint
									? `${failure.message} ${failure.hint}`
									: failure.message,
							})}
						</span>
					) : null}
					{preparation.status === 'blocked' && preparation.blocked ? (
						<Link
							className={styles.blockedLink}
							to={blockedCopy(preparation.blocked).route}
						>
							{t('前往处理')}
							<ChevronRight aria-hidden="true" size={13} strokeWidth={1.8} />
						</Link>
					) : null}
					{notice ? (
						<span className={styles.compactDetail}>{notice}</span>
					) : null}
				</div>
			</div>
		)
	}

	return (
		<section
			className={styles.panel}
			aria-label={t('制作准备')}
			data-tone={preparation.status}
		>
			<div className={styles.head}>
				<h2 className={styles.title}>
					{running && <Spinner size={13} />}
					{title}
				</h2>
				{spend && formatSpend(spend) ? (
					<span className={styles.headSpend}>{formatSpend(spend)}</span>
				) : null}
			</div>
			{failure ? (
				// 准备失败是这页上最需要创作者知道的事，按 alert 语义暴露。
				<p className={styles.failure} role="alert">
					{failure.message}
					{failure.hint ? ` ${failure.hint}` : ''}
				</p>
			) : null}
			{notice ? <p className={styles.notice}>{notice}</p> : null}
			{preparation.status === 'blocked' && preparation.blocked ? (
				<p className={styles.notice}>
					{blockedCopy(preparation.blocked).text}{' '}
					<Link
						className={styles.blockedLink}
						to={blockedCopy(preparation.blocked).route}
					>
						{t('前往处理')}
						<ChevronRight aria-hidden="true" size={13} strokeWidth={1.8} />
					</Link>
				</p>
			) : null}
			{preparation.stages.length > 0 && (
				<ol className={styles.stages}>
					{preparation.stages.map((stage) => (
						<StageRow key={stage.id} stage={stage} now={now} />
					))}
				</ol>
			)}
		</section>
	)
}
