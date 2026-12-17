import {
	ArrowUp,
	CircleStop,
	ImagePlus,
	Maximize2,
	Minimize2,
} from 'lucide-react'
import {
	type ChangeEvent,
	type ClipboardEvent,
	type KeyboardEvent,
	type ReactNode,
	useRef,
} from 'react'
import { scoped } from '../../i18n'
import { IconButton } from '../controls/IconButton'
import { OverlayScrollbar, ScrollArea } from '../layout/ScrollArea'
import { AttachmentStrip, type ChatAttachment } from './AttachmentStrip'
import styles from './Composer.module.css'
import { type ContextChipItem, ContextChips } from './ContextChips'

const t = scoped('kit')

export interface ComposerProps {
	value: string
	onChange: (value: string) => void
	onSend: () => void
	onStop?: () => void
	busy?: boolean
	disabled?: boolean
	placeholder?: string
	expanded?: boolean
	onExpandedChange?: (expanded: boolean) => void
	contextItems?: readonly ContextChipItem[]
	onRemoveContext?: (id: string) => void
	attachments?: readonly ChatAttachment[]
	onAttachFiles?: (files: File[]) => void
	onRemoveAttachment?: (id: string) => void
	onPreviewAttachment?: (item: ChatAttachment) => void
	sendLabel?: string
	stopLabel?: string
	attachLabel?: string
	expandLabel?: string
	collapseLabel?: string
	variant?: 'default' | 'dock'
	leading?: ReactNode
	extraActions?: ReactNode
	showAttach?: boolean
	className?: string
	testId?: string
}

/** 会话输入条：卡片容器，单行 --control-h 起随内容长高至 --composer-max-h（168px），
    展开后在会话面板内向上长至 50% 高、不推移面板边界；Enter 发送、
    Shift+Enter 换行、isComposing 不发送；图片可粘贴或经隐藏文件框挑选。
    原生滚动条隐藏，滚动交给 OverlayScrollbar。 */
export function Composer({
	value,
	onChange,
	onSend,
	onStop,
	busy = false,
	disabled = false,
	placeholder,
	expanded = false,
	onExpandedChange,
	contextItems,
	onRemoveContext,
	attachments,
	onAttachFiles,
	onRemoveAttachment,
	onPreviewAttachment,
	sendLabel,
	stopLabel,
	attachLabel,
	expandLabel,
	collapseLabel,
	variant = 'default',
	leading,
	extraActions,
	showAttach = true,
	className,
	testId,
}: ComposerProps) {
	const field = useRef<HTMLTextAreaElement>(null)
	const fileInput = useRef<HTMLInputElement>(null)
	const inPanel = variant === 'default'
	const buttonSize = inPanel ? 'header' : 'md'

	const canSend =
		!disabled &&
		(value.trim().length > 0 ||
			(attachments?.length ?? 0) > 0 ||
			(contextItems?.length ?? 0) > 0)

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (
			event.key === 'Enter' &&
			!event.shiftKey &&
			!event.nativeEvent.isComposing
		) {
			event.preventDefault()
			if (canSend) onSend()
		}
	}

	const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
		if (!onAttachFiles) return
		const files: File[] = []
		for (const item of Array.from(event.clipboardData?.items ?? [])) {
			if (!item.type.startsWith('image/')) continue
			const file = item.getAsFile()
			if (file) files.push(file)
		}
		if (files.length === 0) return
		// 抽到了图片：阻止把剪贴板原始内容当文本粘进输入框
		event.preventDefault()
		onAttachFiles(files)
	}

	const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
		const files = Array.from(event.target.files ?? [])
		event.target.value = ''
		if (files.length > 0) onAttachFiles?.(files)
	}

	return (
		<div
			className={[styles.composer, className].filter(Boolean).join(' ')}
			data-variant={variant}
			data-expanded={expanded ? 'true' : 'false'}
			data-testid={testId}
		>
			{contextItems?.length || attachments?.length ? (
				<ScrollArea
					className={styles.extras}
					viewportClassName={styles.extrasContent}
				>
					{contextItems && contextItems.length > 0 ? (
						<ContextChips items={contextItems} onRemove={onRemoveContext} />
					) : null}
					{attachments && attachments.length > 0 ? (
						<AttachmentStrip
							items={attachments}
							onRemove={onRemoveAttachment}
							onPreview={onPreviewAttachment}
						/>
					) : null}
				</ScrollArea>
			) : null}
			<input
				ref={fileInput}
				type="file"
				accept="image/*"
				multiple
				hidden
				onChange={handleFiles}
			/>
			<div className={styles.line}>
				{leading ? <span className={styles.leading}>{leading}</span> : null}
				{showAttach ? (
					<IconButton
						icon={ImagePlus}
						size={buttonSize}
						label={attachLabel ?? t('添加图片')}
						disabled={disabled || !onAttachFiles}
						onClick={() => fileInput.current?.click()}
					/>
				) : null}
				<span className={styles.textareaShell}>
					<textarea
						ref={field}
						rows={1}
						className={`nl-scroll-hidden ${styles.textarea}`}
						value={value}
						placeholder={placeholder}
						disabled={disabled}
						onChange={(event) => onChange(event.target.value)}
						onKeyDown={handleKeyDown}
						onPaste={handlePaste}
					/>
					<OverlayScrollbar targetRef={field} />
				</span>
				{onExpandedChange ? (
					<IconButton
						icon={expanded ? Minimize2 : Maximize2}
						size={buttonSize}
						iconSize={inPanel ? 19 : undefined}
						label={
							expanded
								? (collapseLabel ?? t('收起输入框'))
								: (expandLabel ?? t('展开输入框'))
						}
						onClick={() => onExpandedChange(!expanded)}
					/>
				) : null}
				{extraActions}
				{busy && onStop ? (
					<IconButton
						icon={CircleStop}
						size={buttonSize}
						iconSize={inPanel ? 17 : undefined}
						variant="primary"
						label={stopLabel ?? t('停止')}
						onClick={onStop}
					/>
				) : (
					<IconButton
						icon={ArrowUp}
						size={buttonSize}
						iconSize={inPanel ? 24 : undefined}
						variant="primary"
						label={sendLabel ?? t('发送')}
						disabled={!canSend}
						onClick={onSend}
					/>
				)}
			</div>
		</div>
	)
}
