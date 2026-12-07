import type { StyleDto } from '@novelive/creator/contract'
import { CircleAlert, CircleCheck, Pause, PenLine } from 'lucide-react'
import { Chip, Spinner } from '../../components'
import { scoped } from '../../i18n'
import styles from './StylesPage.module.css'

const t = scoped('styles')

/**
 * 画风状态行内标记：图标 + 状态词的紧凑 Chip。
 * 不用圆点；仅在确实有步骤 running 时用 Spinner 表达进行中的等待，
 * 已停止/未开始用静态图标与「已停止」/「待开始」，避免静止状态虚假旋转。
 */
export function StyleStatusChip({
	status,
	running = true,
	neverStarted = false,
}: {
	status: StyleDto['status']
	/** analyzing 态是否有步骤正在运行；false 时展示已停止/待开始而非旋转分析中。 */
	running?: boolean
	neverStarted?: boolean
}) {
	const stopped = status === 'analyzing' && !running
	return (
		<Chip className={styles.statusChip}>
			{status === 'analyzing' && running && <Spinner size={12} />}
			{stopped && <Pause aria-hidden="true" size={12} strokeWidth={1.8} />}
			{status === 'review' && (
				<PenLine aria-hidden="true" size={12} strokeWidth={1.8} />
			)}
			{status === 'ready' && (
				<CircleCheck aria-hidden="true" size={12} strokeWidth={1.8} />
			)}
			{status === 'needs_attention' && (
				<CircleAlert aria-hidden="true" size={12} strokeWidth={1.8} />
			)}
			<span>
				{status === 'analyzing' &&
					(running ? t('分析中') : neverStarted ? t('待开始') : t('已停止'))}
				{status === 'review' && t('待确认')}
				{status === 'ready' && t('可用')}
				{status === 'needs_attention' && t('需要处理')}
			</span>
		</Chip>
	)
}
