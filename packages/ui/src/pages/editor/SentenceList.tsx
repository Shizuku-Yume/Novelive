import type { WorkSettings } from '@novelive/format/model'
import {
	AlignLeft,
	ArrowDown,
	ArrowUp,
	type LucideIcon,
	MessageSquare,
	MessageSquareDashed,
	MessageSquareText,
	MoreHorizontal,
	Sparkles,
	Subtitles,
	Trash2,
} from 'lucide-react'
import { memo, type RefObject, useEffect, useRef } from 'react'
import { IconButton } from '../../components/Button'
import { Chip } from '../../components/Card'
import { Dropdown } from '../../components/Dropdown'
import { Tooltip } from '../../components/Extended'
import { EmptyState } from '../../components/Page'
import { ScrollArea } from '../../components/ScrollArea'
import { msg, scoped } from '../../i18n'
import { type AssetLabelInfo, speakerDisplayName } from './display'
import { RichText } from './RichText'
import type { SentenceKind, SentenceLine } from './sentence-lines'

const t = scoped('editor')

export const kindMeta: Record<
	SentenceKind,
	{ label: string; icon: LucideIcon }
> = {
	dialogue: { label: msg('对白'), icon: MessageSquare },
	inner: { label: msg('内心独白'), icon: MessageSquareDashed },
	narration: { label: msg('旁白'), icon: AlignLeft },
	caption: { label: msg('字幕'), icon: Subtitles },
}

type RowUpdateLine = (
	lineNumber: number,
	patch: { text?: string; displayAs?: string },
) => void

type RowLineOp = (lineNumber: number, position: 'above' | 'below') => void

type RowDeleteOp = (lineNumber: number) => void

type RowMoveOp = (lineNumber: number, direction: 'up' | 'down') => void

type RowAskAgent = (sentence: SentenceLine) => void

interface SentenceRowProps {
	sentence: SentenceLine
	savedRaw: string
	index: number
	active: boolean
	playing: boolean
	dirty: boolean
	pendingRefresh: boolean
	busy: boolean
	editedLineIds: ReadonlySet<string> | undefined
	speakerNames: Record<string, string>
	customMarks: WorkSettings['customMarks']
	expression: { lineId: string; current: string; choices: string[] } | undefined
	assetInfo: AssetLabelInfo
	cardRef: RefObject<HTMLDivElement | null> | undefined
	onSelectLine: (lineNumber: number) => void
	onUpdateLine: RowUpdateLine
	onInsertLine: RowLineOp | undefined
	onDeleteLine: RowDeleteOp | undefined
	onMoveLine: RowMoveOp | undefined
	onChangeExpression: (nextExpression: string) => void
	onSave: () => void
	onDiscard: () => void
	onUndo: () => void
	onAskAgent: RowAskAgent | undefined
}

function sentenceRowEqual(
	prev: SentenceRowProps,
	next: SentenceRowProps,
): boolean {
	return (
		prev.sentence === next.sentence &&
		prev.savedRaw === next.savedRaw &&
		prev.index === next.index &&
		prev.active === next.active &&
		prev.playing === next.playing &&
		prev.dirty === next.dirty &&
		prev.pendingRefresh === next.pendingRefresh &&
		prev.busy === next.busy &&
		prev.editedLineIds === next.editedLineIds &&
		prev.speakerNames === next.speakerNames &&
		prev.customMarks === next.customMarks &&
		prev.expression === next.expression &&
		prev.assetInfo === next.assetInfo &&
		prev.cardRef === next.cardRef &&
		prev.onSelectLine === next.onSelectLine &&
		prev.onUpdateLine === next.onUpdateLine &&
		prev.onInsertLine === next.onInsertLine &&
		prev.onDeleteLine === next.onDeleteLine &&
		prev.onMoveLine === next.onMoveLine &&
		prev.onChangeExpression === next.onChangeExpression &&
		prev.onSave === next.onSave &&
		prev.onDiscard === next.onDiscard &&
		prev.onUndo === next.onUndo &&
		prev.onAskAgent === next.onAskAgent
	)
}

/** 剧本轨单句行：序号 + 类型图标 + 说话人 + 两行截断预览。
 * 选中句不再就地展开（编辑在左栏检查器），行高保持紧凑。 */
export const SentenceRow = memo(function SentenceRow({
	sentence,
	savedRaw,
	index,
	active,
	playing,
	busy,
	editedLineIds,
	speakerNames,
	customMarks,
	cardRef,
	onSelectLine,
	onInsertLine,
	onDeleteLine,
	onMoveLine,
	onAskAgent,
}: SentenceRowProps) {
	const lineDirty = sentence.raw !== savedRaw
	const meta = kindMeta[sentence.kind]
	const KindIcon = meta.icon
	const speakerName = sentence.speaker
		? speakerDisplayName(speakerNames, sentence.speaker)
		: undefined
	const edited =
		lineDirty ||
		(sentence.lineId !== undefined &&
			editedLineIds?.has(sentence.lineId) === true)

	return (
		<div
			ref={cardRef}
			className="editor-sentence-card hover-row"
			data-active={active || undefined}
			data-playing={playing && active ? 'true' : undefined}
		>
			<div className="editor-sentence-row">
				<button
					type="button"
					className="editor-sentence-trigger"
					aria-current={active || undefined}
					onClick={() => onSelectLine(sentence.lineNumber)}
				>
					<span className="editor-sentence-index tabular-nums">
						{index + 1}
					</span>
					<KindIcon
						aria-hidden="true"
						size={15}
						strokeWidth={1.8}
						className="editor-sentence-kind-icon"
						data-active={active || undefined}
					/>
					<span className="editor-sentence-summary">
						{sentence.speaker && (
							<span className="editor-sentence-speaker">
								{sentence.displayAs || speakerName}
								{sentence.displayAs && sentence.displayAs !== speakerName
									? t('（{{name}}）', { name: speakerName })
									: ''}
							</span>
						)}
						<span className="editor-sentence-preview">
							<RichText
								src={sentence.text}
								base="list"
								customMarks={customMarks}
							/>
						</span>
					</span>
					{edited && !lineDirty && (
						<Tooltip text={t('这句改过了')}>
							<span className="editor-edited-dot" />
						</Tooltip>
					)}
					{lineDirty && <Chip>{t('未保存')}</Chip>}
				</button>
				{(onInsertLine || onDeleteLine || onMoveLine || onAskAgent) && (
					<span className="row-actions editor-sentence-row-actions">
						{(onInsertLine || onDeleteLine || onMoveLine) && (
							<Dropdown
								label={t('句子操作')}
								className="editor-row-menu-trigger nl-btn"
								trigger={
									<MoreHorizontal
										aria-hidden="true"
										size={14}
										strokeWidth={1.8}
									/>
								}
								items={[
									{
										label: t('在上方插入一句'),
										icon: ArrowUp,
										disabled: busy || !onInsertLine,
										onSelect: () =>
											onInsertLine?.(sentence.lineNumber, 'above'),
									},
									{
										label: t('在下方插入一句'),
										icon: ArrowDown,
										disabled: busy || !onInsertLine,
										onSelect: () =>
											onInsertLine?.(sentence.lineNumber, 'below'),
									},
									{
										label: t('上移一句'),
										icon: ArrowUp,
										disabled: busy || !onMoveLine,
										onSelect: () => onMoveLine?.(sentence.lineNumber, 'up'),
									},
									{
										label: t('下移一句'),
										icon: ArrowDown,
										disabled: busy || !onMoveLine,
										onSelect: () => onMoveLine?.(sentence.lineNumber, 'down'),
									},
									{
										label: t('删除这句'),
										icon: Trash2,
										danger: true,
										disabled: busy || !onDeleteLine,
										onSelect: () => onDeleteLine?.(sentence.lineNumber),
									},
								]}
							/>
						)}
						{onAskAgent && (
							<Tooltip text={t('问 Agent（带着这句的上下文）')}>
								<IconButton
									icon={Sparkles}
									size={28}
									iconSize={14}
									label={t('问 Agent')}
									disabled={busy}
									onClick={() => onAskAgent(sentence)}
								/>
							</Tooltip>
						)}
					</span>
				)}
			</div>
		</div>
	)
}, sentenceRowEqual)

export function SentenceList({
	sentences,
	savedNvs,
	activeLine,
	dirty,
	pendingRefresh,
	busy,
	playing = false,
	assetInfo,
	editedLineIds,
	speakerNames,
	customMarks,
	expression,
	onSelectLine,
	onUpdateLine,
	onInsertLine,
	onDeleteLine,
	onMoveLine,
	onChangeExpression,
	onSave,
	onDiscard,
	onUndo,
	onAskAgent,
}: {
	sentences: SentenceLine[]
	savedNvs: string
	activeLine: number
	dirty: boolean
	pendingRefresh: boolean
	busy: boolean
	playing?: boolean
	editedLineIds?: ReadonlySet<string>
	speakerNames: Record<string, string>
	customMarks: WorkSettings['customMarks']
	expression: { lineId: string; current: string; choices: string[] } | undefined
	assetInfo: AssetLabelInfo
	onSelectLine: (lineNumber: number) => void
	onUpdateLine: (
		lineNumber: number,
		patch: { text?: string; displayAs?: string },
	) => void
	onInsertLine?: (lineNumber: number, position: 'above' | 'below') => void
	onDeleteLine?: (lineNumber: number) => void
	onMoveLine?: (lineNumber: number, direction: 'up' | 'down') => void
	onChangeExpression: (nextExpression: string) => void
	onSave: () => void
	onDiscard: () => void
	onUndo: () => void
	onAskAgent?: (sentence: SentenceLine) => void
}) {
	const savedLines = savedNvs.split(/\r\n?|\n/)
	const activeRef = useRef<HTMLDivElement>(null)

	useEffect(() => {
		void activeLine
		const card = activeRef.current
		// 只在自己的滚动视口内对齐：scrollIntoView 会连带滚动所有祖先
		// （包括外壳主滚动区），把页首的标记提议横幅顶出屏幕。
		const viewport = card?.closest('[data-scroll-viewport]')
		if (!card || !(viewport instanceof HTMLElement)) return
		const cardRect = card.getBoundingClientRect()
		const viewportRect = viewport.getBoundingClientRect()
		// 与 scrollIntoView({ block: 'nearest' }) 一致的最近边对齐：
		// 完全可见或完全盖住视口都不滚动；只滚动这一个视口，不向祖先传播。
		const above = viewportRect.top - cardRect.top
		const below = cardRect.bottom - viewportRect.bottom
		if (above <= 0 && below <= 0) return
		if (above > 0 && below > 0) return
		viewport.scrollTop +=
			above > 0 ? -Math.min(above, -below) : Math.min(below, -above)
	}, [activeLine])

	if (!sentences.length) {
		return (
			<EmptyState
				icon={MessageSquareText}
				text={t('这一场还没有可编辑的句子')}
			/>
		)
	}

	return (
		<ScrollArea className="editor-sentences-scroll">
			<div
				className="editor-sentence-list"
				data-windowed={sentences.length > 80 || undefined}
			>
				{sentences.map((sentence, index) => {
					const active = sentence.lineNumber === activeLine
					return (
						<SentenceRow
							key={sentence.lineId ?? sentence.lineNumber}
							sentence={sentence}
							savedRaw={savedLines[sentence.lineNumber - 1] ?? ''}
							index={index}
							active={active}
							playing={playing}
							dirty={dirty}
							pendingRefresh={pendingRefresh}
							busy={busy}
							editedLineIds={editedLineIds}
							speakerNames={speakerNames}
							customMarks={customMarks}
							expression={expression}
							assetInfo={assetInfo}
							cardRef={active ? activeRef : undefined}
							onSelectLine={onSelectLine}
							onUpdateLine={onUpdateLine}
							onInsertLine={onInsertLine}
							onDeleteLine={onDeleteLine}
							onMoveLine={onMoveLine}
							onChangeExpression={onChangeExpression}
							onSave={onSave}
							onDiscard={onDiscard}
							onUndo={onUndo}
							onAskAgent={onAskAgent}
						/>
					)
				})}
			</div>
		</ScrollArea>
	)
}
