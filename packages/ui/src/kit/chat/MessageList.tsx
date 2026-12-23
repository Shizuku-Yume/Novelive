import { Check, RotateCcw } from 'lucide-react'
import type { MouseEventHandler, ReactNode } from 'react'
import { scoped } from '../../i18n'
import { Button } from '../controls/Button'
import { ScrollArea } from '../layout/ScrollArea'
import type { CrewRoleId } from '../media/crewRoles'
import { RoleAvatar } from '../media/RoleAvatar'
import { AttachmentStrip, type ChatAttachment } from './AttachmentStrip'
import { Markdown } from './Markdown'
import styles from './MessageList.module.css'

const t = scoped('kit')

export interface ChatMessageItem {
	readonly id: string
	readonly sender: 'user' | 'assistant' | 'system'
	/** system 条目的细分样式：tool 为左对齐带勾选图标的进度行 */
	readonly kind?: 'tool'
	readonly role?: CrewRoleId
	readonly authorLabel?: string
	/** 诚实来源标注，如「流程派发」「制片介入」 */
	readonly originLabel?: string
	readonly text?: string
	readonly streaming?: boolean
	readonly interrupted?: boolean
	readonly failed?: boolean
	readonly attachments?: readonly ChatAttachment[]
	readonly quote?: string
	/** 结构化卡片插槽：DecisionCard / ActionCard / 自定义节点 */
	readonly slot?: ReactNode
	readonly onTextMenu?: MouseEventHandler<HTMLElement>
	readonly retryLabel?: string
	readonly retryDisabled?: boolean
	readonly onRetry?: () => void
}

export interface MessageListProps {
	messages: readonly ChatMessageItem[]
	empty?: ReactNode
	className?: string
	testId?: string
	viewportTestId?: string
	/** 浮在消息流底边中央的操作，如「回到最新」 */
	footer?: ReactNode
}

function metaLine(message: ChatMessageItem): string | null {
	const parts = [message.authorLabel, message.originLabel].filter(Boolean)
	return parts.length > 0 ? parts.join(' · ') : null
}

function MessageTail({
	message,
	label,
}: {
	message: ChatMessageItem
	label?: string
}) {
	if (!(message.failed || message.interrupted) || !message.onRetry) return null
	return (
		<div className={label ? styles.tailSpread : styles.tail}>
			{label ? (
				<span className={message.failed ? styles.tailError : styles.tailStatus}>
					{label}
				</span>
			) : null}
			<Button
				icon={RotateCcw}
				disabled={message.retryDisabled}
				onClick={message.onRetry}
			>
				{message.retryLabel ?? t('重试')}
			</Button>
		</div>
	)
}

function UserMessage({ message }: { message: ChatMessageItem }) {
	const meta = metaLine(message)
	return (
		<div className={styles.row} data-sender="user" data-message-id={message.id}>
			<div className={styles.mine}>
				{meta ? <small className={styles.mineMeta}>{meta}</small> : null}
				{message.quote ? (
					<span className={styles.quote}>{message.quote}</span>
				) : null}
				{message.text && (
					<article onContextMenu={message.onTextMenu}>
						<Markdown text={message.text} />
					</article>
				)}
				{message.attachments && message.attachments.length > 0 ? (
					<AttachmentStrip items={message.attachments} />
				) : null}
			</div>
			{message.slot ? (
				<div className={styles.mineSlot}>{message.slot}</div>
			) : null}
			<MessageTail message={message} />
		</div>
	)
}

function SystemMessage({ message }: { message: ChatMessageItem }) {
	const summary = [message.originLabel, message.text]
		.filter(Boolean)
		.join(' · ')
	const hasRetry = Boolean(
		(message.failed || message.interrupted) && message.onRetry,
	)
	return (
		<div
			className={styles.row}
			data-sender="system"
			data-message-id={message.id}
		>
			{summary && !hasRetry ? (
				message.kind === 'tool' ? (
					<p className={styles.tool}>
						<Check size={14} strokeWidth={1.8} aria-hidden="true" />
						<span>{summary}</span>
					</p>
				) : (
					<p className={styles.system}>{summary}</p>
				)
			) : null}
			{message.slot}
			<MessageTail message={message} label={hasRetry ? summary : undefined} />
		</div>
	)
}

function AssistantMessage({ message }: { message: ChatMessageItem }) {
	const meta = metaLine(message)
	const streaming = message.streaming === true
	return (
		<div className={styles.row} data-sender="assistant">
			<div className={styles.assistant}>
				{message.role ? (
					<RoleAvatar
						role={message.role}
						size="sm"
						className={styles.assistantAvatar}
					/>
				) : null}
				<div className={styles.assistantBody}>
					{meta ? <div className={styles.senderLine}>{meta}</div> : null}
					{message.quote ? (
						<span className={styles.quote}>{message.quote}</span>
					) : null}
					{message.text || streaming ? (
						<article
							className={styles.reply}
							onContextMenu={message.onTextMenu}
						>
							{message.text && (
								<Markdown text={message.text} streaming={streaming} />
							)}
							{streaming ? (
								<span className="typing-caret" aria-hidden="true" />
							) : null}
						</article>
					) : null}
					{message.attachments && message.attachments.length > 0 ? (
						<AttachmentStrip items={message.attachments} />
					) : null}
					{message.slot}
					<MessageTail message={message} />
				</div>
			</div>
		</div>
	)
}

/** 会话消息流：ScrollArea 独立滚动 + 16px 上下渐隐；
    用户消息右缘主色气泡，成员消息左缘纸面气泡，
    流式以 typing-caret / ink-shimmer 标示（不用圆点），出错/中断尾部给重试按钮。 */
export function MessageList({
	messages,
	empty,
	className,
	testId,
	viewportTestId,
	footer,
}: MessageListProps) {
	return (
		<div className={styles.frame}>
			<ScrollArea
				className={[styles.scroll, className].filter(Boolean).join(' ')}
				viewportClassName={styles.viewport}
				testId={testId}
				viewportTestId={viewportTestId}
			>
				<div className={styles.column}>
					{messages.length === 0
						? empty
						: messages.map((message) => {
								if (message.sender === 'user')
									return <UserMessage key={message.id} message={message} />
								if (message.sender === 'system')
									return <SystemMessage key={message.id} message={message} />
								return <AssistantMessage key={message.id} message={message} />
							})}
				</div>
			</ScrollArea>
			{footer && <div className={styles.footer}>{footer}</div>}
		</div>
	)
}
