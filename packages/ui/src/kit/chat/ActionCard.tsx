import type { ReactNode } from 'react'
import { Card } from '../content/Card'
import styles from './ActionCard.module.css'

export interface ActionCardProps {
	title: ReactNode
	/** 诚实来源标注，如「流程派发」「制片介入」 */
	originLabel?: string
	summary?: ReactNode
	/** 文字交付：改前 / 改后两栏 */
	beforeText?: string
	afterText?: string
	/** 图片交付：改前 / 改后预览（object-fit: contain，固定高） */
	beforeImage?: string
	afterImage?: string
	beforeLabel?: string
	afterLabel?: string
	className?: string
	testId?: string
}

/** 会话内交付动作卡：标题 + 来源标注 + 文字差异或前后预览图 + 摘要。
    纯展示：永远不含撤销 / 还原等操作控件。 */
export function ActionCard({
	title,
	originLabel,
	summary,
	beforeText,
	afterText,
	beforeImage,
	afterImage,
	beforeLabel,
	afterLabel,
	className,
	testId,
}: ActionCardProps) {
	const hasImages = Boolean(beforeImage || afterImage)
	const hasText = !hasImages && Boolean(beforeText || afterText)
	return (
		<Card
			padding="compact"
			className={[styles.card, className].filter(Boolean).join(' ')}
			data-testid={testId}
		>
			<div className={styles.head}>
				<div className={styles.title}>{title}</div>
				{originLabel ? (
					<span className={styles.origin}>{originLabel}</span>
				) : null}
			</div>
			{hasImages ? (
				<div
					className={styles.compare}
					data-single={
						Boolean(beforeImage) !== Boolean(afterImage) ? 'true' : undefined
					}
				>
					{beforeImage ? (
						<figure className={styles.cell}>
							<span className={styles.imageBox}>
								<img
									src={beforeImage}
									alt={beforeLabel ?? ''}
									decoding="async"
								/>
							</span>
							{beforeLabel ? (
								<figcaption className={styles.caption}>
									{beforeLabel}
								</figcaption>
							) : null}
						</figure>
					) : null}
					{afterImage ? (
						<figure className={styles.cell}>
							<span className={styles.imageBox}>
								<img src={afterImage} alt={afterLabel ?? ''} decoding="async" />
							</span>
							{afterLabel ? (
								<figcaption className={styles.caption}>{afterLabel}</figcaption>
							) : null}
						</figure>
					) : null}
				</div>
			) : null}
			{hasText ? (
				<div className={styles.compare}>
					{beforeText ? (
						<div className={styles.pane} data-side="before">
							{beforeLabel ? (
								<div className={styles.paneLabel}>{beforeLabel}</div>
							) : null}
							<p className={styles.paneText}>{beforeText}</p>
						</div>
					) : null}
					{afterText ? (
						<div className={styles.pane} data-side="after">
							{afterLabel ? (
								<div className={styles.paneLabel}>{afterLabel}</div>
							) : null}
							<p className={styles.paneText}>{afterText}</p>
						</div>
					) : null}
				</div>
			) : null}
			{summary ? <div className={styles.summary}>{summary}</div> : null}
		</Card>
	)
}
