import type { PendingResult } from '@novelive/creator/contract'
import { Bell, Image as ImageIcon, Sparkles, WandSparkles } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '../../components/Button'
import { usePresence } from '../../components/Motion'
import { ScrollArea } from '../../components/ScrollArea'
import { scoped } from '../../i18n'
import type { MarkProposal } from './MarkProposalBanner'
import { MarkSample } from './MarkProposalBanner'

const t = scoped('editor')

type PendingRewrite = Extract<PendingResult, { kind: 'rewrite' }>
type PendingCandidates = Extract<PendingResult, { kind: 'candidates' }>

export interface PendingTrayProps {
	marks: readonly MarkProposal[]
	pendingRewrites: readonly PendingRewrite[]
	pendingCandidates: readonly PendingCandidates[]
	disabled: boolean
	onAcceptMark(mark: MarkProposal): void
	onRejectMark(mark: MarkProposal): void
	onViewRewrite(row: PendingRewrite): void
	onDiscardRewrite(row: PendingRewrite): void
	onViewCandidates(row: PendingCandidates): void
	onDiscardCandidates(row: PendingCandidates): void
}

function TrayRow({
	icon: Icon,
	title,
	note,
	children,
}: {
	icon: typeof Sparkles
	title: string
	note?: ReactNode
	children: ReactNode
}) {
	return (
		<div className="editor-tray-row">
			<div className="editor-tray-row-head">
				<Icon aria-hidden="true" size={14} strokeWidth={1.8} />
				<span className="editor-tray-row-title">{title}</span>
				{note}
			</div>
			<div className="editor-tray-row-actions">{children}</div>
		</div>
	)
}

/**
 * 页头「待处理 N」弹层：标记提议、未处理重写、候选图集合为一处，
 * 不再以横幅形态挤压舞台。360px 锚定弹层，Esc/外点关闭。
 */
export function PendingTray({
	marks,
	pendingRewrites,
	pendingCandidates,
	disabled,
	onAcceptMark,
	onRejectMark,
	onViewRewrite,
	onDiscardRewrite,
	onViewCandidates,
	onDiscardCandidates,
}: PendingTrayProps) {
	const count = marks.length + pendingRewrites.length + pendingCandidates.length
	const [open, setOpen] = useState(false)
	const [position, setPosition] = useState({ top: 0, right: 0 })
	const buttonRef = useRef<HTMLButtonElement>(null)
	const panelRef = useRef<HTMLDivElement>(null)
	const { mounted, state } = usePresence(open, 140)

	useEffect(() => {
		if (!open) return
		const onPointer = (event: MouseEvent) => {
			const target = event.target as Node
			if (buttonRef.current?.contains(target)) return
			if (panelRef.current?.contains(target)) return
			setOpen(false)
		}
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') {
				event.stopPropagation()
				setOpen(false)
				buttonRef.current?.focus()
			}
		}
		const onScroll = (event: Event) => {
			if (!panelRef.current?.contains(event.target as Node)) setOpen(false)
		}
		document.addEventListener('mousedown', onPointer)
		window.addEventListener('keydown', onKey, true)
		window.addEventListener('scroll', onScroll, true)
		window.addEventListener('resize', onScroll)
		return () => {
			document.removeEventListener('mousedown', onPointer)
			window.removeEventListener('keydown', onKey, true)
			window.removeEventListener('scroll', onScroll, true)
			window.removeEventListener('resize', onScroll)
		}
	}, [open])

	if (!count) return null

	const toggle = () => {
		if (!open) {
			const bounds = buttonRef.current?.getBoundingClientRect()
			if (bounds)
				setPosition({
					top: bounds.bottom + 6,
					right: Math.max(8, window.innerWidth - bounds.right),
				})
		}
		setOpen((v) => !v)
	}

	return (
		<>
			<button
				ref={buttonRef}
				type="button"
				className="editor-tray-trigger"
				aria-expanded={open}
				aria-label={t('待处理 {{count}}', { count })}
				onClick={toggle}
			>
				<Bell aria-hidden="true" size={14} strokeWidth={1.8} />
				{t('待处理')}
				<span className="editor-tray-count tabular-nums">{count}</span>
			</button>
			{mounted &&
				createPortal(
					<div
						ref={panelRef}
						className="editor-tray-panel"
						data-state={state}
						style={{ top: position.top, right: position.right }}
						role="dialog"
						aria-label={t('待处理')}
					>
						<ScrollArea className="editor-tray-scroll">
							{marks.map((mark) => (
								<TrayRow
									key={`mark-${mark.id}`}
									icon={Sparkles}
									title={t('新标记：{{name}}', { name: mark.name })}
									note={<MarkSample mark={mark} />}
								>
									<Button
										size="sm"
										variant="ghost"
										disabled={disabled}
										onClick={() => onRejectMark(mark)}
									>
										{t('拒绝标记')}
									</Button>
									<Button
										size="sm"
										variant="primary"
										disabled={disabled}
										onClick={() => {
											onAcceptMark(mark)
											if (count === 1) setOpen(false)
										}}
									>
										{t('接受标记')}
									</Button>
								</TrayRow>
							))}
							{pendingRewrites.map((row) => (
								<TrayRow
									key={row.pendingId}
									icon={WandSparkles}
									title={t('有一份未处理的重写结果（{{count}} 处改动）', {
										count: row.hunks,
									})}
								>
									<Button
										size="sm"
										variant="secondary"
										onClick={() => {
											setOpen(false)
											onViewRewrite(row)
										}}
									>
										{t('查看')}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => onDiscardRewrite(row)}
									>
										{t('丢弃')}
									</Button>
								</TrayRow>
							))}
							{pendingCandidates.map((row) => (
								<TrayRow
									key={row.pendingId}
									icon={ImageIcon}
									title={t('有一组未处理的候选图（{{count}} 张）', {
										count: row.candidates.length,
									})}
								>
									<Button
										size="sm"
										variant="secondary"
										onClick={() => {
											setOpen(false)
											onViewCandidates(row)
										}}
									>
										{t('查看')}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => onDiscardCandidates(row)}
									>
										{t('丢弃')}
									</Button>
								</TrayRow>
							))}
						</ScrollArea>
					</div>,
					document.body,
				)}
		</>
	)
}
