import {
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Maximize2,
	MessageCircle,
	Minimize2,
	Pencil,
	Plus,
	Sparkles,
	Trash2,
	X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconButton } from '../../components/Button'
import { Collapse } from '../../components/Collapse'
import { ConfirmDialog, Tooltip } from '../../components/Extended'
import { ButtonLink, ErrorNotice } from '../../components/Feedback'
import { Modal } from '../../components/Modal'
import { EmptyState } from '../../components/Page'
import { ScrollArea } from '../../components/ScrollArea'
import { formatChapterLabel } from '../../format/chapter'
import { humanizeError } from '../../format/errors'
import { i18n, scoped } from '../../i18n'
import type { LibraryStore } from '../../shell/library-store'
import styles from './AgentPanel.module.css'
import { Composer } from './Composer'
import {
	type Activity,
	MessageBubble,
	type ProposalActions,
	ScrollField,
	StreamingPlaceholder,
	SummaryDivider,
} from './MessageView'
import { productionTickOf } from './proposal-types'
import {
	type Attachment,
	branchPath,
	type ChatSession,
	type Entry,
	headWithin,
	type Position,
	siblingsOf,
	useAgentChat,
} from './session'

const t = scoped('agent')

type Chat = ReturnType<typeof useAgentChat>
/** UI 事件边界（形态 2）：promise rejection 转成创作者可见的错误，原因进折叠的「详细信息」 */
function guardChat(chat: Chat, action: Promise<unknown>, message: string) {
	void action.catch((cause: unknown) => {
		const humanized = humanizeError(cause)
		chat.setError({ ...humanized, message })
	})
}

function sessionRecency(updatedAt: string): string {
	const time = new Date(updatedAt).getTime()
	if (!Number.isFinite(time)) return ''
	const diff = time - Date.now()
	const minutes = Math.round(diff / 60000)
	const hours = Math.round(diff / 3600000)
	const days = Math.round(diff / 86400000)
	const locale = i18n.language
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
	if (Math.abs(minutes) < 1) return relative.format(0, 'minute')
	if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute')
	if (Math.abs(hours) < 24) return relative.format(hours, 'hour')
	if (Math.abs(days) < 7) return relative.format(days, 'day')
	return new Intl.DateTimeFormat(locale, {
		month: 'short',
		day: 'numeric',
	}).format(time)
}

function RenameInput({
	initial,
	onCancel,
	onSend,
}: {
	initial: string
	onCancel(): void
	onSend(title: string): void
}) {
	const [title, setTitle] = useState(initial)
	return (
		<form
			className={styles.renameForm}
			onSubmit={(event) => {
				event.preventDefault()
				if (title.trim()) onSend(title.trim())
				else onCancel()
			}}
		>
			<input
				// biome-ignore lint/a11y/noAutofocus: 点了重命名就该能直接打字
				autoFocus
				className={`nl-input ${styles.field}`}
				aria-label={t('会话名称')}
				value={title}
				onChange={(event) => setTitle(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === 'Escape') {
						event.stopPropagation()
						onCancel()
					}
				}}
				onBlur={onCancel}
				onClick={(event) => event.stopPropagation()}
			/>
		</form>
	)
}

function SessionMenu({
	chat,
	onDelete,
	onClose,
}: {
	chat: Chat
	onDelete(session: ChatSession): void
	onClose(): void
}) {
	const [renaming, setRenaming] = useState<string>()
	const current = chat.snapshot?.session.sessionId
	const guard = (action: Promise<unknown>, message: string) =>
		guardChat(chat, action, message)
	return (
		<>
			<button
				type="button"
				className={styles.menuItem}
				onClick={() => {
					void chat.create()
					onClose()
				}}
			>
				<Plus aria-hidden="true" size={15} strokeWidth={1.8} /> {t('新会话')}
			</button>
			<ScrollArea className={styles.menuScroll}>
				<ul aria-label={t('会话')} className={styles.menuList}>
					{chat.sessions.map((session) => (
						<li key={session.sessionId} className="hover-row">
							{renaming === session.sessionId ? (
								<RenameInput
									initial={session.title}
									onCancel={() => setRenaming(undefined)}
									onSend={(next) => {
										setRenaming(undefined)
										guard(
											chat.rename(session.sessionId, next),
											t('无法重命名会话，请重试'),
										)
									}}
								/>
							) : (
								<>
									<button
										type="button"
										className={styles.menuItem}
										aria-current={session.sessionId === current}
										onClick={() => {
											void chat.open(session.sessionId)
											onClose()
										}}
									>
										<MessageCircle
											aria-hidden="true"
											size={14}
											strokeWidth={1.8}
											className={styles.sessionIcon}
										/>
										<span className={styles.sessionRowText}>
											<span className={styles.sessionRowTitle}>
												{session.title}
											</span>
											<span className={styles.sessionRowMeta}>
												{sessionRecency(session.updatedAt)}
											</span>
										</span>
									</button>
									<span className={`row-actions ${styles.rowActions}`}>
										<button
											type="button"
											className={styles.iconButton}
											aria-label={t('重命名 {{title}}', {
												title: session.title,
											})}
											title={t('重命名 {{title}}', { title: session.title })}
											onClick={() => setRenaming(session.sessionId)}
										>
											<Pencil aria-hidden="true" size={13} strokeWidth={1.8} />
										</button>
										<button
											type="button"
											className={styles.iconButton}
											aria-label={t('删除 {{title}}', { title: session.title })}
											title={t('删除 {{title}}', { title: session.title })}
											onClick={() => onDelete(session)}
										>
											<Trash2 aria-hidden="true" size={13} strokeWidth={1.8} />
										</button>
									</span>
								</>
							)}
						</li>
					))}
				</ul>
			</ScrollArea>
		</>
	)
}

function EditBox({
	initial,
	allowEmpty,
	onCancel,
	onSend,
}: {
	initial: string
	allowEmpty: boolean
	onCancel(): void
	onSend(text: string): void
}) {
	const [text, setText] = useState(initial)
	return (
		<div className={styles.editBox}>
			<ScrollField
				autoFocus
				aria-label={t('编辑消息')}
				rows={3}
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === 'Escape') {
						event.stopPropagation()
						onCancel()
					}
				}}
			/>
			<div className={styles.actions}>
				<Button size="sm" variant="ghost" onClick={onCancel}>
					{t('取消')}
				</Button>
				<Button
					size="sm"
					variant="primary"
					disabled={!allowEmpty && !text.trim()}
					onClick={() => onSend(text.trim())}
				>
					{t('重新发送')}
				</Button>
			</div>
		</div>
	)
}

function contextLabelOf(
	position: Position | undefined,
	chapterTitles: Record<string, string>,
	chapterOrder: Record<string, number>,
	entryNames: Record<string, string>,
	visualCards?: { cardId: string; kind: string; characterName?: string }[],
): string | null {
	if (!position) return null
	if (position.kind === 'editor') {
		const title = chapterTitles[position.chapterId]
		const index = chapterOrder[position.chapterId]
		const chapter =
			title !== undefined || index !== undefined
				? formatChapterLabel({ index, title })
				: null
		if (!chapter) return null
		return position.sourceIds?.length
			? t('{{chapter}} · {{count}} 段', {
					chapter,
					count: position.sourceIds.length,
				})
			: chapter
	}
	if (position.kind === 'visual') {
		const card = visualCards?.find((c) => c.cardId === position.cardId)
		const name = card
			? card.kind === 'character'
				? card.characterName
				: t('画风')
			: undefined
		return name ? t('视觉设定 · {{card}}', { card: name }) : t('视觉设定')
	}
	if (!position.entryId) return t('设定集')
	const entry = entryNames[position.entryId]
	return entry ? t('设定集 · {{entry}}', { entry }) : t('设定集')
}

export function AgentPanel({
	workId,
	full,
	position,
	positionLive = true,
	modelMissing = false,
	library,
	sessionRequest,
	onSessionRequestConsumed,
	onToggleFull,
	onClose,
}: {
	workId: string
	full: boolean
	position?: Position
	/** 深链请求切到的会话（运行记录页「打开对话」）；消费后经回调清空。 */
	sessionRequest?: string
	onSessionRequestConsumed?(): void
	/** 位置来源页面（编辑器/设定集）是否还挂着；失活后位置 chip 灰显「位置已失效」。 */
	positionLive?: boolean
	/** 主模型角色未分配时输入区换成设置引导（AG-8）。 */
	modelMissing?: boolean
	/** 共享书库（CON-1）：面板不在 outlet 树里，由 AppShell 直接传入。 */
	library?: LibraryStore
	onToggleFull(): void
	onClose(): void
}) {
	const chat = useAgentChat(workId, library)
	const { snapshot } = chat

	// 深链会话请求：面板已挂载时直接切（unmounted 时 hook 初次 load 会兜底
	// 首个会话，这里在 sessions 到达后覆盖成请求的会话）；消费后立刻清空
	// 请求，同一会话再次「打开对话」仍然有效。
	const chatLoaded = chat.loaded
	const chatOpen = chat.open
	useEffect(() => {
		if (!sessionRequest || !chatLoaded) return
		onSessionRequestConsumed?.()
		void chatOpen(sessionRequest)
	}, [sessionRequest, chatLoaded, chatOpen, onSessionRequestConsumed])
	const [menu, setMenu] = useState(false)
	const [renamingCurrent, setRenamingCurrent] = useState(false)
	const [editing, setEditing] = useState<string>()
	const [preview, setPreview] = useState<{ src: string; name: string }>()
	const [deleting, setDeleting] = useState<ChatSession>()
	const [composerExpanded, setComposerExpanded] = useState(false)
	const [detached, setDetached] = useState(false)
	const positionStale = Boolean(position) && !positionLive
	const panel = useRef<HTMLElement>(null)
	const end = useRef<HTMLDivElement>(null)
	const path = snapshot ? branchPath(snapshot.entries, snapshot.headId) : []
	const streaming = snapshot?.status === 'streaming'
	const last = path.at(-1)
	const positionKey = JSON.stringify(position ?? null)

	useEffect(() => panel.current?.focus(), [])
	// biome-ignore lint/correctness/useExhaustiveDependencies: 位置变化时重新附带
	useEffect(() => {
		setDetached(false)
	}, [positionKey])
	// biome-ignore lint/correctness/useExhaustiveDependencies: 新内容到达时贴底
	useEffect(() => {
		end.current?.scrollIntoView({ block: 'end' })
	}, [snapshot])

	// actions / preview / 行级重试全部按引用稳定：memo 化的 MessageBubble
	// 以引用比较它们，任何一块流式 token 到达时引用漂移都会让整列气泡
	// 白重渲（streaming 性能目标）。会话级瞬时状态经 ref 读取，
	// 回调本身不参与渲染节奏。
	const sessionIdRef = useRef<string | undefined>(undefined)
	sessionIdRef.current = snapshot?.session.sessionId
	const resolveRef = useRef(chat.resolve)
	resolveRef.current = chat.resolve
	// 制作快照查找经 ref 镜像读取：production.snapshot 事件每张都是新对象，
	// 若把它列进依赖，actions 引用逐快照漂移，整列气泡的 memo 形同虚设。
	// 依赖章节进度的 redoChapter 卡改为经 productionTick 触发重渲（见下）。
	const productionRef = useRef(chat.production)
	productionRef.current = chat.production
	const productionChapter = useCallback(
		(chapterId: string) =>
			productionRef.current?.chapters.find(
				(chapter) => chapter.chapterId === chapterId,
			),
		[],
	)
	const abortJob = useCallback(
		(proposalId: string) => {
			const sessionId = sessionIdRef.current
			if (!sessionId) return Promise.resolve()
			return window.novelive
				.call('chat.abortJob', { workId, sessionId, proposalId })
				.promise.then(() => undefined)
		},
		[workId],
	)
	const stopProduction = useCallback(
		() =>
			window.novelive
				.call('production.stop', { workId })
				.promise.then(() => undefined),
		[workId],
	)
	const resolveProposal = useCallback<ProposalActions['resolve']>(
		(proposal, decision) => resolveRef.current(proposal.id, decision),
		[],
	)
	const actions: ProposalActions = useMemo(
		() => ({
			chapterTitles: chat.chapterTitles,
			entryNames: chat.entryNames,
			volumeTitles: chat.volumeTitles,
			chapterOrder: chat.chapterOrder,
			assetInfo: chat.assetInfo,
			jobs: chat.jobs,
			productionChapter,
			abortJob,
			stopProduction,
			resolve: resolveProposal,
		}),
		[
			chat.chapterTitles,
			chat.entryNames,
			chat.volumeTitles,
			chat.chapterOrder,
			chat.assetInfo,
			chat.jobs,
			productionChapter,
			abortJob,
			stopProduction,
			resolveProposal,
		],
	)
	const previewAttachment = useCallback(
		(attachment: Attachment) =>
			setPreview({
				src: window.novelive.resourceUrl(attachment.cachePath),
				name: attachment.name,
			}),
		[],
	)
	// send / retry 走 ref 读最新的 chat 与上下文：chat 每渲染都是新对象，
	// 直接列依赖会让回调引用逐渲染漂移，memo 化的气泡形同虚设。
	const chatRef = useRef(chat)
	chatRef.current = chat
	const positionRef = useRef(position)
	positionRef.current = position
	const detachRef = useRef(detached || positionStale)
	detachRef.current = detached || positionStale
	const send = useCallback(
		(
			text: string,
			attachmentIds: string[],
			parentId: string | null,
			attachments?: Attachment[],
		) =>
			chatRef.current.send(
				text,
				attachmentIds,
				parentId,
				detachRef.current ? undefined : positionRef.current,
				attachments,
			),
		[],
	)
	// 重试＝把父级用户消息原样重发成新分支，与「编辑后重新发送」同一条
	// 分支逻辑。按行参数化 + ref 读快照：回调引用在流式全程稳定，
	// memo 化的气泡不用跟着每块 token 重渲。
	const snapshotRef = useRef(snapshot)
	snapshotRef.current = snapshot
	const streamingRef = useRef(streaming)
	streamingRef.current = streaming
	const retryEntry = useCallback(
		(entry: Extract<Entry, { kind: 'message' }>) => {
			const current = snapshotRef.current
			if (!current || streamingRef.current || !entry.parentId) return
			const parent = current.entries.find(
				(candidate) => candidate.id === entry.parentId,
			)
			if (parent?.kind !== 'message') return
			const parentText = parent.parts
				.map((part) => (part.type === 'text' ? part.text : ''))
				.join('')
			const parentImages = parent.parts.flatMap((part) =>
				part.type === 'image' ? [part.attachment.id] : [],
			)
			guardChat(
				chatRef.current,
				send(parentText, parentImages, parent.parentId),
				t('无法重新发送，请重试'),
			)
		},
		[send],
	)
	const contextLabel = detached
		? null
		: contextLabelOf(
				position,
				chat.chapterTitles,
				chat.chapterOrder,
				chat.entryNames,
				chat.production?.visual?.cards,
			)
	// 位置来源（编辑器/设定集）卸载后：chip 仍在但灰显失效，
	// 发送时不再附带——创作者能看见为什么上下文没了。
	const contextChipLabel = positionStale
		? contextLabel
			? `${contextLabel} · ${t('位置已失效')}`
			: t('位置已失效')
		: contextLabel
	const awaiting =
		streaming && (last?.kind !== 'message' || last.role === 'user')

	return (
		<aside
			ref={panel}
			tabIndex={-1}
			className={styles.panel}
			data-full={full}
			aria-label={t('Novelive Agent')}
			onKeyDown={(event) => {
				if (event.key !== 'Escape') return
				if (event.defaultPrevented) return
				if (preview || deleting) return
				event.preventDefault()
				if (composerExpanded) setComposerExpanded(false)
				else if (menu) setMenu(false)
				else if (full) onToggleFull()
				else onClose()
			}}
		>
			<header className={styles.header}>
				<span className={styles.badge} aria-hidden="true">
					<Sparkles size={16} strokeWidth={1.8} />
				</span>
				{renamingCurrent && snapshot ? (
					<RenameInput
						initial={snapshot.session.title}
						onCancel={() => setRenamingCurrent(false)}
						onSend={(next) => {
							setRenamingCurrent(false)
							guardChat(
								chat,
								chat.rename(snapshot.session.sessionId, next),
								t('无法重命名会话，请重试'),
							)
						}}
					/>
				) : (
					<button
						type="button"
						className={styles.sessionButton}
						aria-expanded={menu}
						aria-label={t('切换会话')}
						onClick={() => setMenu(!menu)}
					>
						<span className={styles.sessionTitle}>
							{snapshot?.session.title ?? t('新会话')}
						</span>
						<span className="nl-chevron" data-open={menu}>
							<ChevronDown aria-hidden="true" size={15} strokeWidth={1.8} />
						</span>
					</button>
				)}
				{snapshot && (
					<Tooltip text={t('重命名会话')}>
						<IconButton
							icon={Pencil}
							label={t('重命名会话')}
							size={28}
							iconSize={15}
							disabled={renamingCurrent}
							onClick={() => setRenamingCurrent(true)}
						/>
					</Tooltip>
				)}
				<Tooltip text={full ? t('退出全屏') : t('全屏')}>
					<button
						type="button"
						className={styles.iconButton}
						aria-label={full ? t('退出全屏') : t('全屏')}
						onClick={onToggleFull}
					>
						{full ? (
							<Minimize2 aria-hidden="true" size={16} strokeWidth={1.8} />
						) : (
							<Maximize2 aria-hidden="true" size={16} strokeWidth={1.8} />
						)}
					</button>
				</Tooltip>
				<Tooltip text={t('关闭（Ctrl/⌘+J）')}>
					<button
						type="button"
						className={styles.iconButton}
						aria-label={t('关闭 Novelive Agent')}
						onClick={onClose}
					>
						<X aria-hidden="true" size={16} strokeWidth={1.8} />
					</button>
				</Tooltip>
			</header>
			<Collapse open={menu} className={styles.menuCollapse}>
				<div className={styles.menu}>
					<SessionMenu
						chat={chat}
						onDelete={(session) => {
							setDeleting(session)
							setMenu(false)
						}}
						onClose={() => setMenu(false)}
					/>
				</div>
			</Collapse>
			<ScrollArea className={styles.thread}>
				<div className={styles.messages}>
					{chat.loaded && path.length === 0 && !modelMissing && (
						<p className={styles.empty}>
							{t('和 Novelive Agent 讨论修改，改动都会先给你确认。')}
						</p>
					)}
					{chat.loaded && modelMissing && (
						<EmptyState
							icon={Sparkles}
							text={t('先在设置里配置主模型，Novelive Agent 才能开始工作。')}
							actions={
								<ButtonLink variant="primary" to="/settings/models">
									{t('前往模型设置')}
								</ButtonLink>
							}
						/>
					)}
					{snapshot &&
						path.map((entry) => {
							if (entry.kind !== 'message')
								return <SummaryDivider key={entry.id} summary={entry.summary} />
							const siblings = siblingsOf(snapshot.entries, entry)
							const index = siblings.findIndex((other) => other.id === entry.id)
							const text = entry.parts
								.map((part) => (part.type === 'text' ? part.text : ''))
								.join('')
							const images = entry.parts.flatMap((part) =>
								part.type === 'image' ? [part.attachment.id] : [],
							)
							const go = (offset: number) => {
								const target = siblings[index + offset]
								if (target)
									void chat.open(
										snapshot.session.sessionId,
										headWithin(snapshot, target.id),
									)
							}
							const activity: Activity =
								streaming && entry.id === last?.id
									? 'streaming'
									: chat.stopped.has(entry.id)
										? 'stopped'
										: 'idle'
							const retryable =
								entry.role === 'assistant' &&
								(entry.status === 'failed' || entry.status === 'interrupted') &&
								!streaming &&
								Boolean(entry.parentId)
							// redoChapter 卡的进度重渲按行精准化：会话侧已对快照做结构
							// 相等合并，未变章节行引用不变。只对「有 pending 重做任务」
							// 的提议现算章节版本号——那一章推进时只有依赖它的行重渲，
							// 其余行 prop 逐项不变、memo 直接 bail out；没有 pending
							// 重做的行恒为 0，制作推进完全不惊动它们。
							const productionTick = productionTickOf(
								entry.parts,
								chat.jobs,
								chat.production,
							)
							return (
								<article
									key={entry.id}
									className={styles.message}
									data-role={entry.role}
									aria-label={
										entry.role === 'user'
											? t('我的消息')
											: t('Novelive Agent 的回复')
									}
								>
									{editing === entry.id ? (
										<EditBox
											initial={text}
											allowEmpty={images.length > 0}
											onCancel={() => setEditing(undefined)}
											onSend={(next) => {
												setEditing(undefined)
												guardChat(
													chat,
													send(next, images, entry.parentId),
													t('无法重新发送，请重试'),
												)
											}}
										/>
									) : (
										<MessageBubble
											entry={entry}
											activity={activity}
											actions={actions}
											productionTick={productionTick}
											onPreview={previewAttachment}
											onRetry={retryable ? retryEntry : undefined}
										/>
									)}
									<div className={styles.messageTools}>
										{siblings.length > 1 && (
											<nav className={styles.branches} aria-label={t('分支')}>
												<Tooltip
													text={
														streaming
															? t('回复进行中，稍后再试')
															: t('上一个分支')
													}
												>
													<button
														type="button"
														className={styles.iconButton}
														aria-label={t('上一个分支')}
														disabled={index === 0 || streaming}
														onClick={() => go(-1)}
													>
														<ChevronLeft
															aria-hidden="true"
															size={14}
															strokeWidth={1.8}
														/>
													</button>
												</Tooltip>
												<span className={styles.caption}>
													{index + 1}/{siblings.length}
												</span>
												<Tooltip
													text={
														streaming
															? t('回复进行中，稍后再试')
															: t('下一个分支')
													}
												>
													<button
														type="button"
														className={styles.iconButton}
														aria-label={t('下一个分支')}
														disabled={
															index === siblings.length - 1 || streaming
														}
														onClick={() => go(1)}
													>
														<ChevronRight
															aria-hidden="true"
															size={14}
															strokeWidth={1.8}
														/>
													</button>
												</Tooltip>
											</nav>
										)}
										{entry.role === 'user' && text && editing !== entry.id && (
											<Tooltip
												text={
													streaming
														? t('回复进行中，稍后再试')
														: t('编辑后重新发送')
												}
											>
												<button
													type="button"
													className={styles.iconButton}
													aria-label={t('编辑后重新发送')}
													disabled={streaming}
													onClick={() => setEditing(entry.id)}
												>
													<Pencil
														aria-hidden="true"
														size={14}
														strokeWidth={1.8}
													/>
												</button>
											</Tooltip>
										)}
									</div>
								</article>
							)
						})}
					{awaiting && (
						<article
							className={styles.message}
							data-role="assistant"
							aria-label={t('Novelive Agent 的回复')}
						>
							<StreamingPlaceholder />
						</article>
					)}
					<div ref={end} />
				</div>
			</ScrollArea>
			{chat.error && (
				<ErrorNotice className={styles.errorNotice} error={chat.error} />
			)}
			<Composer
				streaming={streaming ?? false}
				sessionId={snapshot?.session.sessionId ?? null}
				disabled={!chat.loaded}
				blocked={modelMissing}
				contextLabel={contextChipLabel}
				contextStale={positionStale}
				expanded={composerExpanded}
				onExpandedChange={setComposerExpanded}
				onDetachContext={() => setDetached(true)}
				onAttach={chat.attach}
				onSend={(text, ids, attachments) =>
					send(text, ids, snapshot?.headId ?? null, attachments)
				}
				onStop={() => guardChat(chat, chat.stop(), t('无法停止，请重试'))}
				onPreview={(src, name) => setPreview({ src, name })}
			/>
			<ConfirmDialog
				open={Boolean(deleting)}
				title={t('删除会话')}
				message={
					deleting
						? (() => {
								// chat.jobs 只有当前打开的会话（open 时整体替换），
								// 删除其他会话时改用 chat.list 投影的 pendingJobs 计数——
								// 否则有进行中工作流的非当前会话删除时毫无警示（AG-4）。
								const running =
									deleting.sessionId === chat.snapshot?.session.sessionId
										? Object.values(chat.jobs).filter(
												(job) =>
													job.sessionId === deleting.sessionId &&
													job.status === 'pending',
											).length
										: (deleting.pendingJobs ?? 0)
								return running > 0
									? t(
											'删除「{{title}}」后，这个会话里的消息记录都找不回来了。此会话还有进行中的工作流，删除后将不再追踪它们的结果。',
											{ title: deleting.title },
										)
									: t(
											'删除「{{title}}」后，这个会话里的消息记录都找不回来了。',
											{ title: deleting.title },
										)
							})()
						: ''
				}
				confirmLabel={t('删除')}
				danger
				onConfirm={() => {
					if (deleting)
						guardChat(
							chat,
							chat.remove(deleting.sessionId),
							t('无法删除会话，请重试'),
						)
					setDeleting(undefined)
				}}
				onCancel={() => setDeleting(undefined)}
			/>
			<Modal
				open={Boolean(preview)}
				title={preview?.name || t('图片预览')}
				onClose={() => setPreview(undefined)}
				width={760}
			>
				{preview && (
					<div className={styles.previewFrame}>
						<img
							src={preview.src}
							alt={preview.name}
							className={styles.previewImage}
						/>
					</div>
				)}
			</Modal>
		</aside>
	)
}
