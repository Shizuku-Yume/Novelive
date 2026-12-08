import type { CommandOutput } from '@novelive/creator/contract'
import { Check, Copy, ExternalLink, X } from 'lucide-react'
import {
	type CSSProperties,
	type ReactNode,
	useEffect,
	useMemo,
	useState,
} from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { formatChapterLabel, formatParagraphLabel } from '../format/chapter'
import { scoped } from '../i18n'
import { IconButton } from './Button'
import { usePresence } from './Motion'
import { ScrollArea } from './ScrollArea'
import styles from './SourceParagraphPopover.module.css'
import { useToast } from './Toast'

const t = scoped('components')

type SourceParagraph =
	CommandOutput<'bible.sourceParagraphs'>['paragraphs'][number]

/** 高亮命中词：按 highlightTerms 染色（不区分大小写，长词优先防重叠）。 */
function HighlightedText({
	text,
	terms,
}: {
	text: string
	terms: readonly string[]
}) {
	const parts = useMemo((): ReactNode[] => {
		const cleaned = terms
			.filter((term) => term.trim().length > 0)
			.sort((a, b) => b.length - a.length)
		if (!cleaned.length || !text) return [text]
		const pattern = new RegExp(
			cleaned
				.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
				.join('|'),
			'gi',
		)
		const out: ReactNode[] = []
		let cursor = 0
		let seq = 0
		for (const match of text.matchAll(pattern)) {
			if (match.index > cursor) out.push(text.slice(cursor, match.index))
			out.push(
				<mark key={seq++} className={styles.mark}>
					{match[0]}
				</mark>,
			)
			cursor = match.index + match[0].length
		}
		if (cursor < text.length) out.push(text.slice(cursor))
		return out
	}, [text, terms])
	return <>{parts}</>
}

/**
 * 原文段落查看浮层：设定集 / 运行详情的引用来源弹出原文上下文。
 * 锚定触发元素弹出；Esc 关闭并归还焦点。
 */
export function SourceParagraphPopover({
	workId,
	chapterId,
	paragraphId,
	chapterLabel,
	fallbackQuote,
	highlightTerms = [],
	open,
	onClose,
	anchorEl,
}: {
	workId: string
	chapterId: string
	paragraphId: string
	/** 调用方已知的章节展示名（如「第 3 章 · 雨夜」），缺省用后端章序 */
	chapterLabel?: string
	/** IPC 失败/空数据时的兜底引文 */
	fallbackQuote?: string
	/** 需要染色的命中词（引用原文里的证据短语） */
	highlightTerms?: readonly string[]
	open: boolean
	onClose: () => void
	anchorEl?: HTMLElement | null
}) {
	const { mounted, state } = usePresence(open, 140)
	const [data, setData] = useState<SourceParagraph | null>(null)
	const toast = useToast()

	// 打开时拉取原文段落：IPC 空/错都静默退回 fallbackQuote，
	// 面板本身照常打开——创作者至少要能看到引用引文。
	useEffect(() => {
		if (!open) return
		let active = true
		setData(null)
		window.novelive
			.call('bible.sourceParagraphs', {
				workId,
				refs: [{ chapterId, paragraphId }],
			})
			.promise.then((result) => {
				if (!active) return
				setData(result.paragraphs[0] ?? null)
			})
			.catch(() => {
				if (active) setData(null)
			})
		return () => {
			active = false
		}
	}, [open, workId, chapterId, paragraphId])

	// Esc 关闭并归还焦点到锚元素。
	useEffect(() => {
		if (!open) return
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.stopPropagation()
				onClose()
			}
		}
		window.addEventListener('keydown', onKey)
		return () => {
			window.removeEventListener('keydown', onKey)
			anchorEl?.focus?.()
		}
	}, [open, onClose, anchorEl])

	// 锚定定位：默认贴锚点下方，放不下翻到上方；无锚点居中偏上。
	// 锚点在右侧栏（>65% 视口宽）时优先弹在锚点左边，避免盖住被点行、
	// 章节头和引用缩略图。open 依赖刻意保留：每次重新打开都按当前锚点重算。
	const position = useMemo((): CSSProperties => {
		if (!open || !anchorEl)
			return { top: '30%', left: '50%', transform: 'translateX(-50%)' }
		const rect = anchorEl.getBoundingClientRect()
		const width = 400
		// 与 .panel 的 max-height 上限同步（min(440px, 60vh)）。
		const maxHeight = Math.min(440, window.innerHeight * 0.6)
		const gap = 8
		const sidePlaced =
			rect.left > window.innerWidth * 0.65 && rect.left - width - gap >= gap
		if (sidePlaced) {
			// 右栏锚点：贴在被点行左侧，顶部对齐该行且夹在视口内，不浮到页头页签上。
			const top = Math.max(
				gap,
				Math.min(rect.top, window.innerHeight - maxHeight - gap),
			)
			return { top, left: Math.max(gap, rect.left - width - gap) }
		}
		let top = rect.bottom + gap
		if (top + maxHeight > window.innerHeight - gap)
			top = Math.max(gap, rect.top - maxHeight - gap)
		let left = rect.left
		if (left + width > window.innerWidth - gap)
			left = window.innerWidth - width - gap
		return { top, left: Math.max(gap, left) }
	}, [open, anchorEl])

	if (!mounted) return null

	const chapter =
		chapterLabel ??
		(data
			? formatChapterLabel({
					index: data.chapterIndex + 1,
					title: data.chapterTitle,
				})
			: '')
	const paragraph = formatParagraphLabel(data?.paragraphId ?? paragraphId)
	const title = [chapter, paragraph].filter(Boolean).join(' · ')
	const text = data?.text ?? fallbackQuote ?? ''
	const canOpenInEditor = data?.hasScript === true

	const copyText = async () => {
		if (!text) return
		try {
			await navigator.clipboard.writeText(text)
			toast(t('已复制'), Check)
		} catch {
			toast(t('复制失败'), X)
		}
	}

	return createPortal(
		<div
			role="dialog"
			aria-modal="false"
			aria-label={title}
			className={styles.panel}
			data-state={state}
			style={position}
		>
			<div className={styles.header}>
				<span className={styles.titleText}>{title}</span>
				<div className={styles.headerActions}>
					<IconButton
						icon={Copy}
						label={t('复制')}
						size={28}
						disabled={!text}
						onClick={() => void copyText()}
					/>
					<IconButton icon={X} label={t('关闭')} size={28} onClick={onClose} />
				</div>
			</div>
			<ScrollArea className={styles.body}>
				{data?.before ? <p className={styles.context}>{data.before}</p> : null}
				{text ? (
					<p className={styles.target}>
						<HighlightedText text={text} terms={highlightTerms} />
					</p>
				) : (
					<p className={styles.context}>{t('未找到对应的原文段落。')}</p>
				)}
				{data?.after ? <p className={styles.context}>{data.after}</p> : null}
			</ScrollArea>
			{/* 没有「在编辑器中打开」时整条 footer 不渲染，不留半截空栏。 */}
			{canOpenInEditor ? (
				<div className={styles.footer}>
					<Link
						className={styles.action}
						to={`/work/${workId}/edit?chapterId=${chapterId}&paragraph=${paragraphId}`}
						onClick={onClose}
					>
						<ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
						{t('在编辑器中打开')}
					</Link>
				</div>
			) : null}
		</div>,
		document.body,
	)
}
