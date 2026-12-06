import type { StyleDto } from '@novelive/creator/contract'
import { CircleAlert, CircleCheck, PenLine } from 'lucide-react'
import { Chip, Spinner } from '../../components'
import { scoped } from '../../i18n'
import styles from './StylesPage.module.css'

const t = scoped('styles')

/**
 * 画风状态行内标记：图标 + 状态词的紧凑 Chip。
 * 不用圆点；analyzing 用细线 Spinner 表达进行中的等待。
 */
export function StyleStatusChip({ status }: { status: StyleDto['status'] }) {
	return (
		<Chip className={styles.statusChip}>
			{status === 'analyzing' && <Spinner size={12} />}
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
				{status === 'analyzing' && t('分析中')}
				{status === 'review' && t('待确认')}
				{status === 'ready' && t('可用')}
				{status === 'needs_attention' && t('需要处理')}
			</span>
		</Chip>
	)
}
