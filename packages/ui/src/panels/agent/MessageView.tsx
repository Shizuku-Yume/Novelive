import { Ban, CircleAlert, Maximize2 } from 'lucide-react'
import { memo } from 'react'
import { Streamdown } from 'streamdown'
import { ButtonLink, Details } from '../../components/Feedback'
import { humanizeError } from '../../format/errors'
import { scoped } from '../../i18n'
import styles from './MessageView.module.css'
import { BatchProposalCard, ProposalCard } from './ProposalCard'
import { StreamingPlaceholder } from './placeholders'
import type { Activity, ProposalActions } from './proposal-types'
import { SubtaskCard, SubtaskFlatRow } from './SubtaskCard'
import type { Attachment, Entry, Message, Part } from './session'
import { ThinkingBlock } from './ThinkingBlock'
import { ToolCard } from './ToolCard'

const t = scoped('agent')

export { StreamingPlaceholder, SummaryDivider } from './placeholders'
export type { Activity, ProposalActions } from './proposal-types'
export { ScrollField } from './ScrollField'

/* ---- 消息部件渲染 ----
 * memo 比较 parts 数组的逐部件引用与行状态位：mergeMessage 保证未触及的
 * 部件与行引用原样，已落定行在每一块 token 到达时都不重渲。actions 与
 * onPreview 以引用参与比较——调用方必须用 useMemo/useCallback 稳住它们，
 * 否则 memo 形同虚设（AgentPanel 侧已如此）。 */
export const MessageParts = memo(
	function MessageParts({
		parts,
		activity,
		productionTick,
		actions,
		onPreview,
		nested,
		mine,
	}: {
		parts: Part[]
		activity: Activity
		actions: ProposalActions
		/**
		 * 本行依赖的制作章节版本号（AgentPanel 逐行现算）：redoChapter 卡
		 * 的章节推进时版本号变化、memo 放行重渲，卡内经
		 * actions.productionChapter 读到最新进度；其他行的版本号不动。
		 */
		productionTick?: number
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
							productionTick={productionTick}
						/>
					)
				}
				return (
					<BatchProposalCard
						key={`batch-${item.index}`}
						parts={item.batch}
						actions={actions}
						productionTick={productionTick}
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
							productionTick={productionTick}
						/>
					)
			}
			return null
		})
		if (nested) return body
		return <div className={styles.parts}>{body}</div>
	},
	(prev, next) =>
		prev.parts.length === next.parts.length &&
		prev.parts.every((part, index) => part === next.parts[index]) &&
		prev.activity === next.activity &&
		prev.nested === next.nested &&
		prev.mine === next.mine &&
		prev.actions === next.actions &&
		prev.productionTick === next.productionTick &&
		prev.onPreview === next.onPreview,
)

/**
 * 消息气泡的稳定内核：部件渲染 + 助手终态行。memo 比较行对象引用 +
 * 行状态位 + 重试回调引用：mergeMessage 保证未触及的行引用原样，
 * 已落定行在每一块 token 到达时比较即返、气泡整体不重渲。actions 与
 * onPreview 以引用参与比较——调用方必须用 useMemo/useCallback 稳住它们
 * （AgentPanel 侧如此）；onRetry 由调用方用 useCallback 按行参数化（ref 读快照）。
 * 行外壳（编辑切换、分支导航）依赖会话级瞬时状态，不进 memo，
 * 由面板在每行的 <article> 里渲染。
 */
export const MessageBubble = memo(
	function MessageBubble({
		entry,
		activity,
		productionTick,
		actions,
		onPreview,
		onRetry,
	}: {
		entry: Extract<Entry, { kind: 'message' }>
		activity: Activity
		/** 本行依赖的制作章节版本号：透传给 MessageParts/确认卡，参与 memo 比较。 */
		productionTick?: number
		actions: ProposalActions
		onPreview: (attachment: Attachment) => void
		onRetry?(entry: Extract<Entry, { kind: 'message' }>): void
	}) {
		return (
			<div className={styles.bubble}>
				<MessageParts
					parts={entry.parts}
					activity={activity}
					actions={actions}
					mine={entry.role === 'user'}
					productionTick={productionTick}
					onPreview={onPreview}
				/>
				{entry.role === 'assistant' && entry.status && (
					<MessageStatusLine
						status={entry.status}
						error={entry.error}
						onRetry={
							onRetry &&
							(entry.status === 'failed' || entry.status === 'interrupted')
								? () => onRetry(entry)
								: undefined
						}
					/>
				)}
			</div>
		)
	},
	(prev, next) =>
		prev.entry === next.entry &&
		prev.activity === next.activity &&
		prev.actions === next.actions &&
		prev.productionTick === next.productionTick &&
		prev.onPreview === next.onPreview &&
		prev.onRetry === next.onRetry,
)

/**
 * 助手消息的终态行：取消、失败或中断（含创作端崩溃后恢复出来的占位消息）。
 * 与确认卡的 resolution 行同一套样式：小字、可选图标、role="status"。
 * 失败行带出分类后的原因（humanize 后的创作者文案），原始细节收进
 * 折叠的「详细信息」；模型配置类原因附设置链接；重试重发父级用户消息。
 */
export function MessageStatusLine({
	status,
	error,
	onRetry,
}: {
	status: NonNullable<Message['status']>
	error?: Message['error']
	onRetry?(): void
}) {
	// 失败载荷的 code 是模型错误分类（issueKinds 一支），必须走 kind 通道：
	// code 通道会把 not_found/internal 错配到命令错误的通用文案（「请刷新
	// 后重试」），模型配置类病因就被抹平了（AG-1）。上下文超长在聊天里
	// 不按「章节」措辞，单独给会话语境的一句话。
	const failure = error
		? error.code === 'context_limit'
			? {
					message: t(
						'会话内容超出了模型一次能处理的长度，请缩短消息或换个话题重新开始。',
					),
				}
			: humanizeError({ kind: error.code })
		: undefined
	const detail = error?.detail?.trim() || error?.message.trim() || undefined
	const modelConfig =
		error &&
		(error.code === 'auth' ||
			error.code === 'not_found' ||
			error.code === 'invalid_config' ||
			error.code === 'vision_unsupported')
	const label =
		status === 'cancelled'
			? t('已取消')
			: status === 'interrupted'
				? t('回复已中断')
				: failure
					? `${t('失败')} · ${failure.message}`
					: t('失败')
	return (
		<div>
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
				{(status === 'failed' || status === 'interrupted') && onRetry ? (
					<button
						type="button"
						className={styles.retryButton}
						onClick={onRetry}
					>
						{t('重试')}
					</button>
				) : null}
				{status === 'failed' && modelConfig ? (
					<ButtonLink variant="ghost" size="sm" to="/settings/models">
						{t('检查模型设置')}
					</ButtonLink>
				) : null}
			</p>
			{failure?.hint ? (
				<p className={styles.resolution} role="status">
					{failure.hint}
				</p>
			) : null}
			{status === 'failed' && detail ? (
				<Details>
					<pre className={styles.code}>{detail}</pre>
				</Details>
			) : null}
		</div>
	)
}
