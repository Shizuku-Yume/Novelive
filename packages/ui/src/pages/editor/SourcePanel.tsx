import { WandSparkles, X } from 'lucide-react'
import { type RefObject, useEffect, useRef } from 'react'
import { IconButton } from '../../components/Button'
import { ScrollArea } from '../../components/ScrollArea'
import {
	formatParagraphLabel,
	formatParagraphRange,
} from '../../format/chapter'
import { scoped } from '../../i18n'

const t = scoped('editor')

export interface SourcePanelProps {
	paragraphs: readonly { id: string; text: string }[]
	activeSourceIds: readonly string[]
	/** 当前句所属段：左强调条只亮这一段（undefined 时不亮）。 */
	activeParagraphId?: string | undefined
	/** 深链打开时要求滚动到的段落 id（打开后自动清除）。 */
	focusParagraphId?: string | undefined
	disabled: boolean
	viewportRef?: RefObject<HTMLDivElement | null>
	onClose(): void
	onJumpParagraph(paragraphId: string): void
	onAskParagraph(paragraph: { id: string; text: string }): void
}

export function SourcePanel({
	paragraphs,
	activeParagraphId,
	activeSourceIds,
	focusParagraphId,
	disabled,
	viewportRef,
	onClose,
	onJumpParagraph,
	onAskParagraph,
}: SourcePanelProps) {
	const range =
		activeSourceIds.length === 1
			? formatParagraphLabel(activeSourceIds[0])
			: activeSourceIds.length > 1
				? formatParagraphRange(
						activeSourceIds[0],
						activeSourceIds[activeSourceIds.length - 1],
					)
				: ''

	// 深链/跳段时把目标段滚进视口；无目标时滚到第一条已关联段。
	const listRef = useRef<HTMLDivElement>(null)
	const internalViewportRef = useRef<HTMLDivElement | null>(null)
	const activeViewportRef = viewportRef ?? internalViewportRef
	useEffect(() => {
		const host = listRef.current
		const viewport = activeViewportRef.current
		if (!host || !viewport) return
		const targetId =
			focusParagraphId ??
			activeSourceIds.find((id) => paragraphs.some((p) => p.id === id))
		if (!targetId) return
		const el = host.querySelector<HTMLElement>(`[data-paragraph="${targetId}"]`)
		if (!el) return
		// 只滚动原文面板自身的视口，避免 scrollIntoView 连带滚走外层编辑器页头。
		const delta =
			el.getBoundingClientRect().top - viewport.getBoundingClientRect().top
		viewport.scrollTop = Math.max(
			0,
			viewport.scrollTop + delta - viewport.clientHeight / 3,
		)
	}, [focusParagraphId, activeSourceIds, paragraphs, activeViewportRef])

	return (
		<>
			<div className="editor-source-head">
				<span className="editor-source-title">
					{t('原文')}
					{range ? (
						<span className="editor-source-range"> · {range}</span>
					) : null}
				</span>
				<IconButton
					icon={X}
					label={t('收起')}
					size={28}
					iconSize={16}
					onClick={onClose}
				/>
			</div>
			<ScrollArea className="editor-source" viewportRef={activeViewportRef}>
				<div ref={listRef}>
					{paragraphs.map((paragraph) => {
						const linked = activeSourceIds.includes(paragraph.id)
						return (
							<div
								key={paragraph.id}
								data-paragraph={paragraph.id}
								className="hover-row editor-source-card"
								data-linked={linked || undefined}
								data-active={paragraph.id === activeParagraphId || undefined}
							>
								<button
									type="button"
									className="editor-source-item"
									disabled={disabled}
									aria-pressed={linked}
									onClick={() => onJumpParagraph(paragraph.id)}
								>
									{paragraph.text}
								</button>
								<div className="row-actions editor-source-actions">
									<button
										type="button"
										className="editor-source-ask label-caps label-caps-zh"
										disabled={disabled}
										onClick={() => onAskParagraph(paragraph)}
									>
										<WandSparkles
											aria-hidden="true"
											size={12}
											strokeWidth={1.8}
										/>
										{t('让 Agent 按这段修改')}
									</button>
								</div>
							</div>
						)
					})}
				</div>
			</ScrollArea>
		</>
	)
}
