import type { ReactNode } from 'react'
import { scoped } from '../../i18n'
import { ProgressMeter } from '../content/ProgressMeter'
import { StatusWord } from '../content/StatusWord'
import styles from './VolumeList.module.css'

const t = scoped('kit')

export interface VolumeListWork {
	readonly workId: string
	readonly title: string
}

export interface VolumeListItem {
	readonly volumeId: string
	readonly title: string
	readonly publishedCount: number
	readonly totalCount: number
	readonly pendingCount?: number
	/** 覆盖默认的「{{count}} 项待确认」文案 */
	readonly pendingLabel?: string
	/** 覆盖默认的「{{published}} / {{total}} 章」文案 */
	readonly progressLabel?: string
	/** 卷内嵌套的作品导航（仅 activeVolumeId 命中时展开） */
	readonly works?: readonly VolumeListWork[]
}

export interface VolumeListProps {
	heading?: ReactNode
	items: readonly VolumeListItem[]
	activeVolumeId?: string | null
	activeWorkId?: string | null
	onSelectVolume?: (volumeId: string) => void
	onSelectWork?: (workId: string, volumeId: string) => void
	className?: string
	testId?: string
}

/** 分卷列表（制作台左列）：卷行 + 发布进度计 + 待确认数；激活卷下展开作品导航行。 */
export function VolumeList({
	heading,
	items,
	activeVolumeId,
	activeWorkId,
	onSelectVolume,
	onSelectWork,
	className,
	testId,
}: VolumeListProps) {
	return (
		<div
			className={[styles.list, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			{heading ? <h3 className={styles.heading}>{heading}</h3> : null}
			<ul className={styles.items}>
				{items.map((item) => {
					const active = item.volumeId === activeVolumeId
					const pending = item.pendingCount ?? 0
					const progressLabel =
						item.progressLabel ??
						t('{{published}} / {{total}} 章', {
							published: item.publishedCount,
							total: item.totalCount,
						})
					const works =
						active && item.works && item.works.length > 1
							? item.works
							: undefined
					return (
						<li key={item.volumeId} className={styles.item}>
							<button
								type="button"
								className={styles.volume}
								data-active={active || undefined}
								aria-current={active || undefined}
								aria-expanded={
									item.works && item.works.length > 1 ? active : undefined
								}
								onClick={() => onSelectVolume?.(item.volumeId)}
							>
								<span className={styles.volumeTop}>
									<span className={styles.volumeTitle}>{item.title}</span>
									{pending > 0 ? (
										<StatusWord tone="danger">
											{item.pendingLabel ??
												t('{{count}} 项待确认', {
													count: pending,
												})}
										</StatusWord>
									) : null}
								</span>
								<span className={styles.volumeMeta}>
									<ProgressMeter
										className={styles.progress}
										size="sm"
										value={item.publishedCount}
										max={item.totalCount}
										ariaLabel={progressLabel}
									/>
									<StatusWord className="tabular-nums">
										{progressLabel}
									</StatusWord>
								</span>
							</button>
							{works ? (
								<div className={styles.works}>
									{works.map((work) => {
										const workActive = work.workId === activeWorkId
										return (
											<button
												key={work.workId}
												type="button"
												className={styles.work}
												data-active={workActive || undefined}
												aria-current={workActive || undefined}
												onClick={() =>
													onSelectWork?.(work.workId, item.volumeId)
												}
											>
												{work.title}
											</button>
										)
									})}
								</div>
							) : null}
						</li>
					)
				})}
			</ul>
		</div>
	)
}
