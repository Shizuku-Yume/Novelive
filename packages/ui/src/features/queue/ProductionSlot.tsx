import {
	ChevronRight,
	CirclePause,
	ListOrdered,
	Loader,
	Moon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button, ErrorNotice } from '../../kit'
import styles from './ProductionSlot.module.css'
import { useQueueSnapshot } from './QueueProvider'

export function ProductionSlot({ onOpen }: { onOpen: () => void }) {
	const { t } = useTranslation('queue')
	const snapshot = useQueueSnapshot()
	const queue = snapshot?.queue
	const active = queue?.entries.find(
		({ workId }) => workId === queue.activeWorkId,
	)
	// 没有在做的，但有作品停在确认点：说清楚是在等人，不是没事做。
	const asking =
		active || queue?.slotState !== 'idle'
			? undefined
			: queue.entries.find(({ state }) => state === 'waiting_confirm')
	let pending = 0
	let stopped = 0
	if (queue) {
		for (const entry of queue.entries) {
			if (entry.state === 'done') continue
			pending++
			if (entry.state === 'paused') stopped++
		}
	}
	const state = {
		idle: { label: t('空闲'), icon: Moon },
		running: { label: t('制作中'), icon: Loader },
		stopped: { label: t('已停止'), icon: CirclePause },
		waiting_confirm: { label: t('待确认'), icon: ListOrdered },
	}
	const status = queue
		? state[asking ? 'waiting_confirm' : queue.slotState]
		: {
				label: snapshot?.error ? t('无法读取制作槽') : t('正在连接创作端'),
				icon: ListOrdered,
			}
	return (
		<div>
			<Button
				variant="unstyled"
				icon={status.icon}
				className={styles.slot}
				aria-label={t('打开制作队列')}
				onClick={onOpen}
			>
				<span className={styles.copy}>
					<strong>{status.label}</strong>
					{queue && (
						<span className={styles.detail}>
							{(active ?? asking)?.title ??
								(!pending
									? t('没有排队的作品')
									: pending === stopped
										? t('{{count}} 部作品已停止', { count: stopped })
										: t('队列中有 {{count}} 部作品', { count: pending }))}
						</span>
					)}
				</span>
				<ChevronRight className={styles.chevron} aria-hidden="true" />
			</Button>
			{snapshot?.error && <ErrorNotice error={snapshot.error} />}
		</div>
	)
}
