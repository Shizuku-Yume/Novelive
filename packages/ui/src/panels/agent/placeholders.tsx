import { ArchiveRestore } from 'lucide-react'
import { useState } from 'react'
import { Collapse } from '../../components/Collapse'
import { scoped } from '../../i18n'
import { ChevronIcon } from './ChevronIcon'
import styles from './MessageView.module.css'

const t = scoped('agent')

/* ---- 流式占位气泡 ---- */
export function StreamingPlaceholder() {
	return (
		<div className={styles.streamBubble}>
			<span className={`ink-shimmer ${styles.streamBubbleText}`}>
				{t('正在组织回复')}
			</span>
			<span className="typing-caret" />
		</div>
	)
}

/* ---- 摘要分隔条 ---- */
export function SummaryDivider({ summary }: { summary: string }) {
	const [open, setOpen] = useState(false)
	return (
		<div className={styles.summaryDivider}>
			<button
				type="button"
				className={styles.summaryToggle}
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<span className={styles.summaryRule} aria-hidden="true" />
				<span className={styles.summaryLabel}>
					<ArchiveRestore aria-hidden="true" size={12} strokeWidth={1.8} />
					{t('较早的内容已压缩成摘要')}
					<ChevronIcon open={open} size={13} />
				</span>
				<span className={styles.summaryRule} aria-hidden="true" />
			</button>
			<Collapse open={open}>
				<div className={styles.summaryBox}>{summary}</div>
			</Collapse>
		</div>
	)
}
