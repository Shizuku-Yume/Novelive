import { Check, ChevronRight, RotateCw, ZoomIn } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { scoped } from '../../i18n'
import { StatusWord } from '../content/StatusWord'
import { Button, Spinner } from '../controls/Button'
import { IconButton } from '../controls/IconButton'
import { FadeImage } from '../media/FadeImage'
import { ImageLightbox } from '../media/ZoomImage'
import styles from './CandidateCompare.module.css'

const t = scoped('kit')

export type CandidateAspect = 'portrait' | 'expression' | 'scene'

export interface CandidateOption {
	/** e.g. candidateId or 'current' */
	readonly id: string
	readonly label: string
	readonly src: string
	readonly alt?: string
	readonly isCurrent?: boolean
	readonly warning?: string
}

export interface CandidateCompareItem {
	readonly id: string
	readonly label: string
	readonly aspect?: CandidateAspect
	readonly meta?: string
	readonly detailLabel?: string
	readonly onOpenDetail?: () => void
	readonly status?: 'pending' | 'running' | 'failed'
	readonly statusText?: string
	readonly options: readonly CandidateOption[]
	readonly selectedOptionId?: string | null
	readonly onRetry?: () => void
	readonly retryLabel?: string
	readonly footer?: ReactNode
}

export interface CandidateCompareProps {
	items: readonly CandidateCompareItem[]
	onSelect: (itemId: string, optionId: string) => void
	/** 'grid' 为多列对比网格（默认），'single' 为单卡通栏详情态 */
	layout?: 'grid' | 'single'
	/** 在有尺寸容器的有限空间里，让唯一一组对照占满网格并保留图下标签。 */
	fitPair?: boolean
	/** 开启后悬停/聚焦候选项浮现查看大图灯箱按钮 */
	zoomable?: boolean
	empty?: ReactNode
	className?: string
	testId?: string
}

/** 重画候选比较：auto-fill 卡片网格（卡最小宽 --compare-card-min-w=440px，
    1920 一行 ≥3 卡）。卡内当前图与候选图按素材比例（3:4 / 16:9 / 1:1）并排，
    图高上限 --compare-image-h=220px；选中项外圈描边 + 右上勾标，标签永远在图下方不叠图。 */
export function CandidateCompare({
	items,
	onSelect,
	layout = 'grid',
	fitPair = false,
	zoomable = true,
	empty,
	className,
	testId,
}: CandidateCompareProps) {
	const [lightbox, setLightbox] = useState<{ src: string; alt: string }>()
	const classes = [styles.root, className].filter(Boolean).join(' ')
	if (items.length === 0) {
		return (
			<div className={classes} data-testid={testId}>
				{empty}
			</div>
		)
	}
	return (
		<div className={classes} data-testid={testId}>
			<div
				className={layout === 'single' ? styles.single : styles.grid}
				data-fit-pair={fitPair || undefined}
			>
				{items.map((item) => (
					<CompareCard
						key={item.id}
						item={item}
						onSelect={onSelect}
						onZoom={
							zoomable
								? (option) =>
										setLightbox({
											src: option.src,
											alt: option.alt ?? `${item.label} · ${option.label}`,
										})
								: undefined
						}
					/>
				))}
			</div>
			{zoomable ? (
				<ImageLightbox
					open={Boolean(lightbox)}
					src={lightbox?.src ?? ''}
					alt={lightbox?.alt ?? ''}
					onClose={() => setLightbox(undefined)}
				/>
			) : null}
		</div>
	)
}

function CompareCard({
	item,
	onSelect,
	onZoom,
}: {
	item: CandidateCompareItem
	onSelect: CandidateCompareProps['onSelect']
	onZoom?: (option: CandidateOption) => void
}) {
	const aspect = item.aspect ?? 'portrait'
	const running = item.status === 'running'
	const failed = item.status === 'failed'
	const showPair = !running && item.options.length > 0
	// running 时候选区整体换成状态区；failed 且无可展示候选时同样独占高度；
	// failed 且保留当前图时，失败说明与重试钮并排放在 .pair 右侧，避免把图往下推或重复报错。
	const statusSolo = running || (failed && !showPair)
	const inlineFailed = failed && showPair
	const showTopStatus = statusSolo || (!failed && item.statusText != null)
	return (
		<section
			className={styles.card}
			data-compare-item={item.id}
			data-aspect={aspect}
			data-status={item.status}
		>
			<header className={styles.head}>
				<h3 className={styles.title} title={item.label}>
					{item.label}
				</h3>
				{item.meta ? <span className={styles.meta}>{item.meta}</span> : null}
				{item.detailLabel != null ? (
					item.onOpenDetail ? (
						<button
							type="button"
							className={styles.detail}
							onClick={item.onOpenDetail}
						>
							{item.detailLabel}
							<ChevronRight size={13} strokeWidth={1.8} aria-hidden="true" />
						</button>
					) : (
						<span className={styles.meta}>{item.detailLabel}</span>
					)
				) : null}
			</header>
			{showTopStatus ? (
				<div
					className={styles.status}
					data-compare-status={item.status}
					data-solo={statusSolo || undefined}
				>
					{running ? <Spinner size={16} /> : null}
					{failed ? (
						<StatusWord tone="danger">{item.statusText}</StatusWord>
					) : item.statusText ? (
						<span>{item.statusText}</span>
					) : null}
					{failed && item.onRetry ? (
						<Button icon={RotateCw} onClick={item.onRetry}>
							{item.retryLabel ?? t('重试')}
						</Button>
					) : null}
				</div>
			) : null}
			{showPair ? (
				<div className={styles.pair}>
					{item.options.map((option) => {
						const selected = option.id === item.selectedOptionId
						const alt = option.alt ?? `${item.label} · ${option.label}`
						return (
							<div key={option.id} className={styles.optionWrap}>
								<button
									type="button"
									className={styles.option}
									data-compare-option={option.id}
									data-current={option.isCurrent || undefined}
									aria-pressed={selected}
									onClick={() => onSelect(item.id, option.id)}
								>
									<span className={styles.image} data-compare-image="">
										<FadeImage src={option.src} alt={alt} />
										{selected ? (
											<span className={styles.check} aria-hidden="true">
												<Check size={14} strokeWidth={1.8} aria-hidden="true" />
											</span>
										) : null}
									</span>
									<span className={styles.optionLabel}>{option.label}</span>
									{option.warning && !(failed && item.statusText) ? (
										<span className={styles.warning}>{option.warning}</span>
									) : null}
								</button>
								{onZoom ? (
									<IconButton
										icon={ZoomIn}
										size="sm"
										variant="secondary"
										label={t('查看大图')}
										className={styles.zoomBtn}
										onClick={() => onZoom(option)}
									/>
								) : null}
							</div>
						)
					})}
					{inlineFailed && (item.statusText || item.onRetry) ? (
						<div
							className={styles.statusInline}
							data-compare-status={item.status}
						>
							{item.statusText ? (
								<StatusWord tone="danger">{item.statusText}</StatusWord>
							) : null}
							{item.onRetry ? (
								<Button icon={RotateCw} onClick={item.onRetry}>
									{item.retryLabel ?? t('重试')}
								</Button>
							) : null}
						</div>
					) : null}
				</div>
			) : null}
			{item.footer ? <div className={styles.footer}>{item.footer}</div> : null}
		</section>
	)
}
