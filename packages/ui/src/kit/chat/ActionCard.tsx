import { type ReactNode, useMemo, useState } from 'react'
import { diffLines, inlineDiff } from '../../format/diff'
import { scoped } from '../../i18n'
import { Card } from '../content/Card'
import { FadeImage } from '../media/FadeImage'
import { ImageLightbox } from '../media/ZoomImage'
import styles from './ActionCard.module.css'

const t = scoped('kit')

function CardImage({
	src,
	alt,
	label,
}: {
	src: string
	alt: string
	label?: string
}) {
	const [open, setOpen] = useState(false)
	return (
		<figure className={styles.cell}>
			<button
				type="button"
				className={styles.imageBox}
				onClick={() => setOpen(true)}
			>
				<FadeImage src={src} alt={alt} />
			</button>
			{label && <figcaption className={styles.caption}>{label}</figcaption>}
			<ImageLightbox
				open={open}
				src={src}
				alt={alt}
				onClose={() => setOpen(false)}
			/>
		</figure>
	)
}

export interface ActionCardProps {
	title: ReactNode
	/** 诚实来源标注，如「流程派发」「制片介入」 */
	originLabel?: string
	/** 标题右侧的去向按钮，如「去剧本」 */
	link?: ReactNode
	summary?: ReactNode
	/** 文字交付：小改在原文里标出，大改列改前 / 改后两栏 */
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
    图片可放大，永远不含撤销 / 还原等操作控件。 */
export function ActionCard({
	title,
	originLabel,
	link,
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
	const changes = useMemo(
		() =>
			beforeText && afterText && !beforeLabel && !afterLabel
				? inlineDiff(beforeText, afterText)
				: undefined,
		[beforeText, afterText, beforeLabel, afterLabel],
	)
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
				{link}
			</div>
			{hasImages ? (
				<div
					className={styles.compare}
					data-single={
						Boolean(beforeImage) !== Boolean(afterImage) ? 'true' : undefined
					}
				>
					{beforeImage && (
						<CardImage
							src={beforeImage}
							label={beforeLabel}
							alt={beforeLabel ?? t('修改前')}
						/>
					)}
					{afterImage && (
						<CardImage
							src={afterImage}
							label={afterLabel}
							alt={afterLabel ?? t('修改后')}
						/>
					)}
				</div>
			) : null}
			{hasText && changes ? (
				<div className={styles.pane}>
					{diffLines(changes).map((line, row) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: 交付记录不会再变，行序就是身份。
						<p key={row} className={styles.paneText}>
							{line.map(({ kind, text }, i) => {
								const Tag =
									kind === 'removed' ? 'del' : kind === 'added' ? 'ins' : 'span'
								// biome-ignore lint/suspicious/noArrayIndexKey: 同上。
								return <Tag key={i}>{text}</Tag>
							})}
						</p>
					))}
				</div>
			) : null}
			{hasText && !changes ? (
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
