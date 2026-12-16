import type { ReactNode } from 'react'
import { StatusTag, type StatusTagTone } from '../content/StatusTag'
import { StatusWord } from '../content/StatusWord'
import { SegmentedTabs } from '../controls/SegmentedTabs'
import styles from './ImpactList.module.css'

export interface ImpactDispositionOption {
	readonly value: string
	readonly label: string
}

export interface ImpactListItem {
	readonly id: string
	readonly title: string
	readonly kindLabel?: string
	readonly detail?: string
	readonly affectedCount?: number
	readonly affectedLabel?: string
	readonly tone?: 'neutral' | 'warning' | 'danger'
	readonly dispositions?: readonly ImpactDispositionOption[]
	readonly selectedDisposition?: string
}

export interface ImpactListProps {
	heading?: ReactNode
	summary?: ReactNode
	items: readonly ImpactListItem[]
	onDispositionChange?: (itemId: string, disposition: string) => void
	empty?: ReactNode
	/** 卡片表面层级：sunken（默认，嵌在抬起主列）或 raised（嵌在下沉侧列防沉中沉） */
	tone?: 'sunken' | 'raised'
	className?: string
	testId?: string
}

type ImpactTone = NonNullable<ImpactListItem['tone']>

const kindTone: Record<ImpactTone, StatusTagTone> = {
	neutral: 'neutral',
	warning: 'warning',
	danger: 'error',
}

/** K4 影响预览：sunken 容器 + hairline 分隔行；每行标题 / 类型标签 / 明细 /
    受影响量，逐项处置用 SegmentedTabs（2–5 项，不用下拉）。 */
export function ImpactList({
	heading,
	summary,
	items,
	onDispositionChange,
	empty,
	tone = 'sunken',
	className,
	testId,
}: ImpactListProps) {
	return (
		<section
			className={[styles.root, className].filter(Boolean).join(' ')}
			data-tone={tone}
			data-testid={testId}
		>
			{heading != null || summary != null ? (
				<header className={styles.head}>
					{heading != null ? (
						<h3 className={styles.heading}>{heading}</h3>
					) : null}
					{summary != null ? (
						<div className={styles.summary}>{summary}</div>
					) : null}
				</header>
			) : null}
			{items.length === 0 ? (
				empty != null ? (
					<div className={styles.empty}>{empty}</div>
				) : null
			) : (
				<ul className={styles.list}>
					{items.map((item) => {
						const tone = item.tone ?? 'neutral'
						const hasAffected =
							item.affectedCount != null || item.affectedLabel != null
						const hasDispositions =
							item.dispositions != null && item.dispositions.length > 0
						return (
							<li
								key={item.id}
								className={styles.row}
								data-impact-item={item.id}
								data-tone={tone}
							>
								<div className={styles.body}>
									<div className={styles.titleRow}>
										<span className={styles.title}>{item.title}</span>
										{item.kindLabel ? (
											<StatusTag size="sm" tone={kindTone[tone]}>
												{item.kindLabel}
											</StatusTag>
										) : null}
									</div>
									{item.detail ? (
										<p className={styles.detail}>{item.detail}</p>
									) : null}
									{hasAffected ? (
										<StatusWord tone={tone}>
											{item.affectedCount != null
												? `${item.affectedCount} `
												: ''}
											{item.affectedLabel}
										</StatusWord>
									) : null}
								</div>
								{hasDispositions ? (
									<SegmentedTabs
										className={styles.dispositions}
										ariaLabel={item.title}
										items={item.dispositions.map((option) => ({
											value: option.value,
											label: option.label,
											disabled: !onDispositionChange,
											testId: `impact-${item.id}-${option.value}`,
										}))}
										value={
											item.selectedDisposition ??
											item.dispositions[0]?.value ??
											''
										}
										onChange={(value) => onDispositionChange?.(item.id, value)}
									/>
								) : null}
							</li>
						)
					})}
				</ul>
			)}
		</section>
	)
}
