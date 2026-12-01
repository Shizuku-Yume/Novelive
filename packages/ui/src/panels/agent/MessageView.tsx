import { Ban, CircleAlert, Maximize2 } from 'lucide-react'
import { Streamdown } from 'streamdown'
import { scoped } from '../../i18n'
import styles from './MessageView.module.css'
import { BatchProposalCard, ProposalCard } from './ProposalCard'
import { StreamingPlaceholder } from './placeholders'
import type { Activity, ProposalActions } from './proposal-types'
import { SubtaskCard, SubtaskFlatRow } from './SubtaskCard'
import type { Attachment, Message, Part } from './session'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCard } from './ToolCard'

const t = scoped('agent')

export { StreamingPlaceholder, SummaryDivider } from './placeholders'
export type { Activity, ProposalActions } from './proposal-types'
export { ScrollField } from './ScrollField'

/* ---- 消息部件渲染 ---- */
export function MessageParts({
	parts,
	activity,
	actions,
	onPreview,
	nested,
	mine,
}: {
	parts: Part[]
	activity: Activity
	actions: ProposalActions
	onPreview: (attachment: Attachment) => void
	nested?: boolean
	mine?: boolean
}) {
	const streaming = activity === 'streaming'
	const hasActiveStep =
		streaming &&
		parts.some(
			(part) =>
				(part.type === 'tool' && part.result === undefined) ||
				(part.type === 'subtask' && part.status === 'running'),
		)
	// 流式期间仍在进行的思考：最后一段 reasoning，且其后没有实质内容（允许结尾的空文本占位）
	const lastReasoningIndex = parts.findLastIndex(
		(part) => part.type === 'reasoning',
	)
	const lastActiveReasoning =
		streaming &&
		lastReasoningIndex >= 0 &&
		parts
			.slice(lastReasoningIndex + 1)
			.every((after) => after.type === 'text' && after.text === '')
			? lastReasoningIndex
			: -1
	const lastIndex = parts.length - 1
	const lastNonEmptyTextIndex = parts.findLastIndex(
		(part) => part.type === 'text' && part.text !== '',
	)
	// 一回合提出的多张提议卡合并成一张批量确认卡：连续相邻的 proposal 部件
	// 归为一组，两项以上用批量框渲染，单项维持原样。组内逐条同意/拒绝。
	type ProposalPartItem = Extract<Part, { type: 'proposal' }>
	type Grouped =
		| { part: Part; index: number }
		| { batch: ProposalPartItem[]; index: number }
	const grouped: Grouped[] = []
	for (const [index, part] of parts.entries()) {
		if (part.type === 'proposal') {
			const last = grouped.at(-1)
			if (last && 'batch' in last) {
				last.batch.push(part)
				continue
			}
			if (last && 'part' in last && last.part.type === 'proposal') {
				grouped.pop()
				grouped.push({
					batch: [last.part as ProposalPartItem, part],
					index: last.index,
				})
				continue
			}
		}
		grouped.push({ part, index })
	}
	const body = grouped.map((item) => {
		if ('batch' in item) {
			if (item.batch.length === 1) {
				const part = item.batch[0]
				return (
					<ProposalCard
						key={part.proposal.id}
						proposal={part.proposal}
						savedRewrite={part.rewrite}
						actions={actions}
					/>
				)
			}
			return (
				<BatchProposalCard
					key={`batch-${item.index}`}
					parts={item.batch}
					actions={actions}
				/>
			)
		}
		const { part, index } = item
		const key = `${part.type}-${index}`
		switch (part.type) {
			case 'text': {
				if (streaming && index === lastIndex && part.text === '') {
					if (hasActiveStep) return null
					return <StreamingPlaceholder key={key} />
				}
				const caret = streaming && index === lastNonEmptyTextIndex
				const bubble = nested || mine ? undefined : styles.textBubble
				return (
					<div key={key} className={bubble}>
						<Streamdown
							className={styles.markdown}
							codeBlockMaxHeight={0}
							parseIncompleteMarkdown={streaming}
						>
							{part.text}
						</Streamdown>
						{caret ? (
							<span className="typing-caret" aria-hidden="true" />
						) : null}
					</div>
				)
			}
			case 'reasoning':
				return (
					<ThinkingBlock
						key={key}
						text={part.text}
						active={streaming && index === lastActiveReasoning}
						defaultOpen={streaming && index === lastActiveReasoning}
					/>
				)
			case 'image':
				return (
					<span key={key} className="nl-img-thumb">
						<button
							type="button"
							className={`nl-img-thumb-btn ${styles.thumb}`}
							aria-label={t('查看图片 {{name}}', {
								name: part.attachment.name,
							})}
							title={part.attachment.name}
							onClick={() => onPreview(part.attachment)}
						>
							<img
								src={window.novelive.resourceUrl(part.attachment.cachePath)}
								alt={part.attachment.name}
							/>
							<span className="nl-img-thumb-mask" aria-hidden="true">
								<Maximize2 size={16} strokeWidth={1.8} />
							</span>
						</button>
					</span>
				)
			case 'tool':
				return (
					<ToolCard
						key={part.id}
						part={part}
						activity={activity}
						actions={actions}
						hasSubtask={parts.some(
							(other) => other.type === 'subtask' && other.id === part.id,
						)}
					/>
				)
			case 'subtask':
				return nested ? (
					<SubtaskFlatRow key={part.id} part={part} activity={activity} />
				) : (
					<SubtaskCard key={part.id} part={part} activity={activity} />
				)
			case 'proposal':
				// 单项提议不成批量组，按原样渲染单张确认卡。
				return (
					<ProposalCard
						key={part.proposal.id}
						proposal={part.proposal}
						savedRewrite={part.rewrite}
						actions={actions}
					/>
				)
		}
		return null
	})
	if (nested) return body
	return <div className={styles.parts}>{body}</div>
}

/**
 * 助手消息的终态行：取消、失败或中断（含创作端崩溃后恢复出来的占位消息）。
 * 与确认卡的 resolution 行同一套样式：小字、可选图标、role="status"。
 */
export function MessageStatusLine({
	status,
}: {
	status: NonNullable<Message['status']>
}) {
	const label =
		status === 'cancelled'
			? t('已取消')
			: status === 'interrupted'
				? t('回复已中断')
				: t('失败')
	return (
		<p
			className={styles.resolution}
			data-tone={status === 'cancelled' ? undefined : 'error'}
			role="status"
		>
			{status === 'cancelled' ? (
				<Ban aria-hidden="true" size={14} strokeWidth={1.8} />
			) : (
				<CircleAlert aria-hidden="true" size={14} strokeWidth={1.8} />
			)}
			{label}
		</p>
	)
}
