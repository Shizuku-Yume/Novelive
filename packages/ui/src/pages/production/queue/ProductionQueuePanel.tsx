import {
	ArrowDown,
	ArrowUp,
	ChevronRight,
	ListVideo,
	Play,
	Square,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import {
	Button,
	coverGradient,
	Details,
	EmptyState,
	IconButton,
	SectionLabel,
} from '../../../components'
import { scoped } from '../../../i18n'
import { workRoute } from '../../../routes/production'
import { formatActivePreparationStage } from '../preparationStageSummary'
import styles from './ProductionQueuePanel.module.css'

const t = scoped('production')

type WorkRow = { link: { workId: string }; title: string }
type InactiveRow =
	| (WorkRow & {
			status: 'awaiting_confirm'
			reason?: string
	  })
	| (WorkRow & {
			status: 'paused'
			reason?: string
			visualPending?: boolean
	  })
	| (WorkRow & {
			status: 'done'
			reason?: string
	  })
	| (WorkRow & {
			status: 'preparing'
			visualPending?: boolean
			preparation: {
				status: 'running' | 'stopped' | 'failed' | 'blocked' | 'done'
				activeStage?: {
					id: 'preview' | 'synthesis' | 'screening' | 'candidates'
					done: number
					total: number
				}
				done: number
				total: number
			}
	  })
	| {
			bindingKey: string
			title: string
			status: 'unavailable'
			reason?: string
			detail?: string
	  }
/**
 * 等待视觉定稿的行（task 06 契约修订 fx-ui §2 的 visualPending 投影）：
 * 从准备/暂停两段提出来单列，行的主入口是工作台链接。
 */
type VisualPendingRow = Extract<InactiveRow, { status: 'paused' | 'preparing' }>
type Props = {
	queue: { active: WorkRow | null; queued: WorkRow[]; inactive: InactiveRow[] }
	busy: boolean
	onMove(workId: string, direction: -1 | 1): void
	onContinue(workId: string): void
	onStop(workId: string): void
}

/** 准备中状态词：准备是制作的一部分，状态词仍是「制作中」族，细节写阶段。 */
function preparingLabel(work: Extract<InactiveRow, { status: 'preparing' }>) {
	const { preparation } = work
	const summary = preparation.activeStage
		? formatActivePreparationStage(preparation.activeStage)
		: preparation.total > 0
			? `${preparation.done} / ${preparation.total}`
			: undefined
	switch (preparation.status) {
		case 'running':
			return summary ? t('准备中 · {{summary}}', { summary }) : t('准备中')
		case 'stopped':
			return t('准备已停止')
		case 'failed':
			return t('准备失败')
		case 'blocked':
			return t('准备被挡住')
		case 'done':
			return t('准备完成 · 等你定稿')
	}
}

function pausedLabel(work: InactiveRow) {
	if (work.status === 'done') return t('已完成')
	if (work.status === 'unavailable') return t('工程不可用')
	if (work.status === 'preparing')
		return work.visualPending ? t('视觉设定等你定稿') : preparingLabel(work)
	if (work.status === 'awaiting_confirm') return t('第一章做好了，试玩后继续')
	if (work.visualPending) return t('视觉设定等你定稿')
	switch (work.reason) {
		case 'chapter_failed':
			return t('章节需要处理')
		case 'image_unsupported':
			return t('出图需要处理')
		case 'budget_paused':
			return t('已暂停：模型预算不足')
		case 'crashed':
			return t('异常退出后已暂停')
		default:
			return t('已暂停')
	}
}

function Cover({ workId }: { workId: string }) {
	return (
		<div
			className={styles.cover}
			aria-hidden="true"
			style={{ background: coverGradient(workId) }}
		/>
	)
}

export function ProductionQueuePanel({
	queue,
	busy,
	onMove,
	onContinue,
	onStop,
}: Props) {
	const awaitingConfirm = queue.inactive.filter(
		(work): work is Extract<InactiveRow, { status: 'awaiting_confirm' }> =>
			work.status === 'awaiting_confirm',
	)
	// 等待视觉定稿（visualPending 投影）的行从准备/暂停两段里提出来单列：
	// 它们等的不是模型调用而是创作者进工作台定稿，行的主入口是工作台
	// 链接，不是「继续准备/继续制作」。
	const visualPendingRows = queue.inactive.filter(
		(work): work is VisualPendingRow =>
			(work.status === 'preparing' || work.status === 'paused') &&
			work.visualPending === true,
	)
	const preparingWorks = queue.inactive.filter(
		(work): work is Extract<InactiveRow, { status: 'preparing' }> =>
			work.status === 'preparing' && work.visualPending !== true,
	)
	const inactive = queue.inactive.filter(
		(work) =>
			work.status !== 'awaiting_confirm' &&
			work.status !== 'preparing' &&
			!(work.status === 'paused' && work.visualPending === true),
	)
	const runningPreparation = preparingWorks.find(
		(work) => work.preparation.status === 'running',
	)
	const resumable = inactive.filter(
		(work): work is Extract<InactiveRow, { status: 'paused' }> =>
			work.status === 'paused' && work.reason !== 'chapter_failed',
	)
	const promoted =
		!queue.active && resumable.length > 0 ? resumable[0] : undefined
	return (
		<section className={styles.panel} aria-label={t('制作队列')}>
			{queue.active ? (
				<Button
					variant="danger"
					icon={Square}
					disabled={busy}
					onClick={() => queue.active && onStop(queue.active.link.workId)}
					className={styles.topAction}
				>
					{t('立即停止')}
				</Button>
			) : runningPreparation ? (
				<Button
					variant="danger"
					icon={Square}
					disabled={busy}
					onClick={() => onStop(runningPreparation.link.workId)}
					className={styles.topAction}
				>
					{t('停止准备')}
				</Button>
			) : promoted ? (
				<Button
					variant="primary"
					icon={Play}
					disabled={busy}
					onClick={() => onContinue(promoted.link.workId)}
					className={styles.topAction}
				>
					{t('继续制作')}
				</Button>
			) : null}
			{(queue.active || queue.queued.length > 0) && (
				<section>
					<div className={styles.sectionLabel}>
						<SectionLabel>{t('排队中')}</SectionLabel>
					</div>
					<div className={styles.rows}>
						{queue.active && (
							<div className={`glass-panel ${styles.row}`}>
								<Cover workId={queue.active.link.workId} />
								<span className={styles.rowText}>
									<Link
										className={styles.rowLink}
										to={workRoute('production', queue.active.link.workId)}
									>
										<span className={styles.title}>{queue.active.title}</span>
									</Link>
									<span className={styles.status}>{t('正在制作')}</span>
								</span>
							</div>
						)}
						{queue.queued.length > 0 && (
							<ol className={styles.rows} aria-label={t('排队中')}>
								{queue.queued.map((work, index) => (
									<li
										className={`glass-panel hover-row ${styles.row}`}
										key={work.link.workId}
									>
										<Cover workId={work.link.workId} />
										<span className={styles.rowText}>
											<Link
												className={styles.rowLink}
												to={workRoute('production', work.link.workId)}
											>
												<span className={styles.title}>{work.title}</span>
											</Link>
											<span className={styles.status}>
												{t('排队中 · {{value}}', {
													value: index + (queue.active ? 2 : 1),
												})}
											</span>
										</span>
										<span className={`row-actions ${styles.reorder}`}>
											<IconButton
												icon={ArrowUp}
												label={t('提前：{{title}}', { title: work.title })}
												disabled={busy || index === 0}
												onClick={() => onMove(work.link.workId, -1)}
											/>
											<IconButton
												icon={ArrowDown}
												label={t('延后：{{title}}', { title: work.title })}
												disabled={busy || index === queue.queued.length - 1}
												onClick={() => onMove(work.link.workId, 1)}
											/>
										</span>
									</li>
								))}
							</ol>
						)}
					</div>
				</section>
			)}
			{preparingWorks.length > 0 && (
				<section>
					<div className={styles.sectionLabel}>
						<SectionLabel>{t('正在准备')}</SectionLabel>
					</div>
					<ul className={styles.rows}>
						{preparingWorks.map((work) => {
							const running = work.preparation.status === 'running'
							return (
								<li
									className={`glass-panel ${styles.row}`}
									key={`preparing:${work.link.workId}`}
								>
									<Cover workId={work.link.workId} />
									<span className={styles.rowText}>
										<Link
											className={styles.rowLink}
											to={workRoute('production', work.link.workId)}
										>
											<span className={styles.title}>{work.title}</span>
										</Link>
										<span className={styles.status}>
											{preparingLabel(work)}
										</span>
									</span>
									{running ? (
										<IconButton
											icon={Square}
											label={t('停止准备：{{title}}', { title: work.title })}
											disabled={busy}
											onClick={() => onStop(work.link.workId)}
										/>
									) : work.preparation.status ===
										'done' ? // 准备已跑完、停在视觉设定工作台等定稿：没有可继续的准备，
									// 动作入口是作品页浮现的工作台门，标题链接已指向那里。
									null : (
										<Button
											variant="secondary"
											size="sm"
											disabled={busy}
											onClick={() => onContinue(work.link.workId)}
										>
											{t('继续准备')}
										</Button>
									)}
								</li>
							)
						})}
					</ul>
				</section>
			)}
			{visualPendingRows.length > 0 && (
				<section>
					<div className={styles.sectionLabel}>
						<SectionLabel>{t('等你定稿')}</SectionLabel>
					</div>
					<ul className={styles.rows}>
						{visualPendingRows.map((work) => (
							<li key={work.link.workId}>
								<Link
									className={`glass-panel ${styles.row}`}
									to={workRoute('visual', work.link.workId)}
								>
									<Cover workId={work.link.workId} />
									<span className={styles.rowText}>
										<span className={styles.title}>{work.title}</span>
										<span className={`${styles.status} ${styles.confirm}`}>
											{t('视觉设定等你定稿')}
										</span>
									</span>
									<ChevronRight
										size={18}
										strokeWidth={1.8}
										className={styles.chevron}
										aria-hidden="true"
									/>
								</Link>
							</li>
						))}
					</ul>
				</section>
			)}
			{awaitingConfirm.length > 0 && (
				<section>
					<div className={styles.sectionLabel}>
						<SectionLabel>{t('等你确认')}</SectionLabel>
					</div>
					<ul className={styles.rows}>
						{awaitingConfirm.map((work) => (
							<li key={work.link.workId}>
								<Link
									className={`glass-panel ${styles.row}`}
									to={workRoute('confirmFirst', work.link.workId)}
								>
									<Cover workId={work.link.workId} />
									<span className={styles.rowText}>
										<span className={styles.title}>{work.title}</span>
										<span className={`${styles.status} ${styles.confirm}`}>
											{pausedLabel(work)}
										</span>
									</span>
									<ChevronRight
										size={18}
										strokeWidth={1.8}
										className={styles.chevron}
										aria-hidden="true"
									/>
								</Link>
							</li>
						))}
					</ul>
				</section>
			)}
			{inactive.length > 0 && (
				<section>
					<div className={styles.sectionLabel}>
						<SectionLabel>{t('未在排队')}</SectionLabel>
					</div>
					<ul className={styles.rows}>
						{inactive.map((work) => {
							const resumableRow =
								work.status === 'paused' &&
								work.reason !== 'chapter_failed' &&
								work !== promoted
							const unavailable = work.status === 'unavailable'
							return (
								<li
									className={`glass-panel ${styles.row}`}
									key={
										work.status === 'unavailable'
											? `unavailable:${work.bindingKey}`
											: work.link.workId
									}
								>
									<Cover
										workId={
											work.status === 'unavailable'
												? work.bindingKey
												: work.link.workId
										}
									/>
									<span className={styles.rowText}>
										{unavailable ? (
											<span className={styles.title}>{work.title}</span>
										) : (
											<Link
												className={styles.rowLink}
												to={workRoute('production', work.link.workId)}
											>
												<span className={styles.title}>{work.title}</span>
											</Link>
										)}
										<span className={styles.status}>{pausedLabel(work)}</span>
										{unavailable && work.detail ? (
											<Details>
												<p>{work.detail}</p>
											</Details>
										) : null}
									</span>
									{resumableRow && (
										<Button
											variant="secondary"
											size="sm"
											disabled={busy}
											onClick={() => onContinue(work.link.workId)}
										>
											{t('继续制作')}
										</Button>
									)}
								</li>
							)
						})}
					</ul>
				</section>
			)}
			{!queue.active && !queue.queued.length && !queue.inactive.length && (
				<EmptyState
					icon={ListVideo}
					title={t('暂无制作任务')}
					text={t('开始制作一部作品后，它会出现在这里。')}
				/>
			)}
		</section>
	)
}
