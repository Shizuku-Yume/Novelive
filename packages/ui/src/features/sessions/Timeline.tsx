import type {
	CommandOutput,
	CrewProposalDto,
	DecisionRef,
	DecisionSelection,
	GatePart,
	ObjectRef,
	SessionEntryDto,
} from '@novelive/creator/contract'
import { Quote } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	ActionCard,
	Button,
	type ChatMessageItem,
	Collapse,
	CREW_ROLE_META,
	DecisionCard,
	Details,
	ErrorNotice,
	MessageList,
	Textarea,
	Tile,
} from '../../kit'
import { attachmentUrl, call, imageUrl } from './api'
import type { Decisions, Target } from './host'
import { useSessions } from './host'
import s from './Sessions.module.css'

function ReviewNotes({
	fields,
}: {
	fields: NonNullable<SessionEntryDto['card']>['fields']
}) {
	const { t } = useTranslation('sessions')
	const [expanded, setExpanded] = useState(false)
	const notes = [
		...new Set(
			fields
				?.filter((field) => !field.citation)
				.map((field) => display(field.value))
				.filter(Boolean),
		),
	]
	const note = (text: string) => <div key={text}>{text}</div>
	return (
		<>
			{notes.slice(0, 3).map(note)}
			{notes.length > 3 && (
				<div>
					<Collapse open={expanded}>
						<div className={s.reviewNotes}>{notes.slice(3).map(note)}</div>
					</Collapse>
					<Button
						variant="ghost"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{expanded
							? t('收起修改要求')
							: t('展开其余 {{count}} 项', { count: notes.length - 3 })}
					</Button>
				</div>
			)}
		</>
	)
}

type Run = (action: () => Promise<void>, conflictHint?: string) => void
type Receipt = CommandOutput<'crew.decision'>

type Approval = {
	selection?: DecisionSelection
	part?: GatePart
	candidateId?: string
}

async function readApproval(
	ref: DecisionRef,
	keep: string,
	skip: string,
): Promise<Approval> {
	const { workId, itemId, partId, decisionKind, resultRevision, target } = ref
	if (decisionKind === 'outline') {
		const { draft, baseRevisions } = await call('workflow.outline.get', {
			workId,
		})
		return { selection: draft ?? { baseRevisions } }
	}
	const canvas = await call('canvas.get', { workId, itemId, partId })
	const part = canvas.activePart
	if (
		part?.status !== 'ready' ||
		part.proposalId !== ref.proposalId ||
		part.resultRevision !== resultRevision
	)
		return {}
	if (decisionKind === 'playtest')
		return {
			selection: part.publicationId
				? { publicationId: part.publicationId }
				: undefined,
		}
	const screening = decisionKind === 'screen_illustrations'
	const { draft } = await call('crew.draft.get', {
		workId,
		kind: 'review',
		partId,
		ownerId: screening ? 'illustrations' : target.id,
		baseRevision: screening ? resultRevision : target.revision,
	})
	if (screening && canvas.illustrations) {
		const saved = new Map(
			draft?.content.illustrations?.map((row) => [row.illustrationId, row]),
		)
		return {
			selection: {
				illustrations: canvas.illustrations.map((row) => {
					const edit = saved.get(row.illustrationId)
					const selected = edit?.selected ?? row.keep
					return {
						illustrationId: row.illustrationId,
						keep: selected,
						category: edit?.category ?? row.category,
						note: edit?.note ?? row.note,
						use: selected ? keep : skip,
					}
				}),
			},
		}
	}
	return {
		part,
		candidateId:
			draft?.content.visual?.candidateId ??
			ref.selectedCandidateId ??
			part.candidates[0]?.candidateId,
	}
}

function DecisionResult({ result }: { result: Receipt }) {
	const { t } = useTranslation('sessions')
	const go = useNavigate()
	const { closeWork } = useSessions()
	const { workId, decisionId, writes, queue, resultRoute } = result
	const entry = queue.entries.find((row) => row.workId === workId)
	// order is a persistent tie-breaker, not the current position after priority changes.
	const waiting = queue.entries.filter(
		(row) =>
			row.state === 'queued' &&
			row.eligible &&
			row.workId !== queue.activeWorkId,
	)
	const position = waiting.findIndex((row) => row.workId === workId) + 1
	const states = {
		queued: position ? t('队列第 {{n}} 位', { n: position }) : t('等待调度'),
		running: t('制作中'),
		paused: t('已暂停'),
		waiting_confirm: t('待确认'),
		needs_attention: t('需要处理'),
		done: t('制作完成'),
	}
	const held =
		result.status === 'held' ||
		(result.decision === 'approve' &&
			result.status !== 'executed' &&
			entry?.manualStop)
	const kinds: Record<string, string> = {
		gate_part: t('审阅决定'),
		asset: t('素材'),
		outline: t('目录'),
		illustrations: t('插图取舍'),
		work: t('作品'),
		chapter: t('章节'),
	}
	const labels = Array.from(
		new Set(writes.map((w) => kinds[w.kind]).filter(Boolean)),
	)
	return (
		<div data-testid="receipt">
			{held ? t('继续制作后执行') : display(result.summary, t('已处理'))} ·{' '}
			{t('写入 {{count}} 项，待处理 {{left}} 项', {
				count: writes.length,
				left: result.remainingItemIds.length,
			})}
			{labels.length > 0 && ' · ' + labels.join(' / ')}
			{entry && (
				<div>
					{t('制作队列')} ·{' '}
					{entry.manualStop ? t('已停止') : states[entry.state]}
				</div>
			)}
			<Button
				variant="ghost"
				onClick={() => {
					closeWork(workId)
					go(
						'/notification?' +
							new URLSearchParams({
								workId: resultRoute.workId,
								decision: decisionId,
							}),
					)
				}}
			>
				{t('查看结果')}
			</Button>
		</div>
	)
}

function Proposal({
	proposal,
	decision,
	batchId,
	receipt,
	busy,
	run,
}: {
	proposal: CrewProposalDto
	decision?: DecisionRef
	batchId?: string
	receipt?: Receipt
	busy: boolean
	run: Run
}) {
	const { t } = useTranslation('sessions')
	const [reason, setReason] = useState('')
	const [resolved, setResolved] = useState<Receipt>()
	const [key, setKey] = useState<string>()
	const result = receipt ?? resolved
	const statuses = {
		pending: t('待确认'),
		approved: t('已批准'),
		executed: t('已执行'),
		rejected: t('已拒绝'),
		expired: t('已失效'),
		conflict: t('已变化'),
	}
	const actions = { approve: t('同意'), reject: t('拒绝'), return: t('退回') }
	const batch =
		decision?.decisionKind === 'execute_batch' ||
		decision?.decisionKind === 'downstream_chapter_rework'
	const [approval, setApproval] = useState<Approval>()
	const [error, fail] = useState<string>()
	const [version, retry] = useState(0)
	const [picked, pick] = useState<string>()
	const needsChoice =
		decision &&
		[
			'outline',
			'screen_illustrations',
			'choose_style',
			'choose_outfit',
			'playtest',
		].includes(decision.decisionKind)
	useEffect(() => {
		if (!decision || !needsChoice || result) return
		void version
		let current = true
		fail(undefined)
		setApproval(undefined)
		void readApproval(decision, t('制作参考'), t('不采用')).then(
			(value) => {
				if (current) setApproval(value)
			},
			(reason) => {
				if (current) fail(humanizeError(reason).message)
			},
		)
		return () => {
			current = false
		}
	}, [decision, needsChoice, t, result, version])
	const candidateId = picked ?? approval?.candidateId
	const part = approval?.part
	const selection: DecisionSelection | undefined =
		part && candidateId && decision?.orderedCandidateIds?.includes(candidateId)
			? { assetId: part.target.id, candidateId, styleRef: part.styleRef }
			: batch && batchId
				? {
						batchId,
						choice:
							decision?.decisionKind === 'execute_batch'
								? 'execute'
								: 'restart_new',
					}
				: approval?.selection
	const rows =
		selection && 'illustrations' in selection
			? selection.illustrations
			: undefined
	const kept = rows?.filter((row) => row.keep).length ?? 0
	function resolve(choice: 'approve' | 'reject' | 'return') {
		if (!decision) return
		const {
			workId,
			proposalId,
			gateId,
			partId,
			itemId,
			target,
			resultRevision,
		} = decision
		const decisionId = key ?? crypto.randomUUID()
		setKey(decisionId)
		run(async () => {
			const response = await call('session.proposal.resolve', {
				decisionId,
				workId,
				proposalId,
				gateId,
				partId,
				itemId,
				target,
				expectedRevision: resultRevision,
				decision: choice,
				reason: reason.trim() || undefined,
				selection: choice === 'approve' ? selection : undefined,
			})
			setResolved(response.receipt)
		})
	}
	const statusTone = result
		? result.status === 'unknown'
			? 'error'
			: result.decision !== 'approve'
				? 'neutral'
				: 'success'
		: proposal.status === 'pending'
			? 'warning'
			: proposal.status === 'approved' || proposal.status === 'executed'
				? 'success'
				: proposal.status === 'conflict' || proposal.status === 'expired'
					? 'error'
					: 'neutral'
	return (
		<DecisionCard
			testId="decision"
			title={
				<span data-proposal-id={proposal.proposalId}>
					{display(proposal.title, t('提案'))}
				</span>
			}
			detail={display(proposal.summary)}
			status={
				result
					? result.status === 'unknown'
						? t('结果不明')
						: t('已处理')
					: statuses[proposal.status]
			}
			statusTone={statusTone}
			receipt={result && <DecisionResult result={result} />}
			actions={
				!result &&
				decision &&
				proposal.status === 'pending' && (
					<div className={s.decisionActions}>
						{error && (
							<>
								<ErrorNotice error={{ message: error }} />
								<Button onClick={() => retry((n) => n + 1)}>{t('重试')}</Button>
							</>
						)}
						{approval && !selection && (
							<ErrorNotice error={{ message: t('已变化') }} />
						)}
						{rows && (
							<div>
								{t('保留 {{count}} 张，排除 {{rest}} 张', {
									count: kept,
									rest: rows.length - kept,
								})}
							</div>
						)}
						{part && (
							<div className={s.actions}>
								{part.candidates.map((candidate, i) => {
									const label = t('候选 {{n}}', { n: i + 1 })
									return (
										<Tile
											variant="thumb"
											key={candidate.candidateId}
											src={
												candidate.cachePath
													? imageUrl(candidate.cachePath)
													: undefined
											}
											caption={label}
											ariaLabel={label}
											selected={candidate.candidateId === candidateId}
											onClick={
												busy ? undefined : () => pick(candidate.candidateId)
											}
										/>
									)
								})}
							</div>
						)}
						<Textarea
							rows={1}
							placeholder={t('补充意见')}
							value={reason}
							disabled={busy}
							onChange={setReason}
						/>
						<div className={s.actions}>
							{decision.allowedActions.map((action) => (
								<Button
									key={action}
									variant={action === 'approve' ? 'primary' : 'secondary'}
									disabled={
										busy ||
										(action === 'return' && !reason.trim()) ||
										(action === 'approve' &&
											(batch || needsChoice) &&
											!selection)
									}
									onClick={() => resolve(action)}
								>
									{batch && action === 'approve'
										? t('同意执行这批返工')
										: actions[action]}
								</Button>
							))}
						</div>
					</div>
				)
			}
		/>
	)
}

type Props = Decisions & {
	detail: CommandOutput<'session.get'>
	target: Target
	delta: string
	more: () => void
	busy: boolean
	run: Run
	quote: (quote: { label: string; body: string; target: ObjectRef }) => void
	settings: () => void
}
export function Timeline({
	detail,
	target,
	delta,
	more,
	items,
	receipts,
	batches,
	busy,
	run,
	quote,
	settings,
}: Props) {
	const { t } = useTranslation('sessions')
	const { SourceLink, closeWork } = useSessions()
	const go = useNavigate()
	const { session, entries, proposals, relatedProposals } = detail
	const { role, sessionId, workId, tailEntryId } = session
	const messages: ChatMessageItem[] = []
	const retry = () =>
		run(async () => {
			if (tailEntryId)
				await call('session.retry', {
					workId,
					sessionId,
					tailEntryId,
					interruptedExecutionId: session.executionId,
				})
		}, t('请核对交付凭据，只有当前未交付的尾轮可以重试。'))
	const unverified = entries.some(
		(e) =>
			e.card?.error?.actions.includes('verify_delivery') &&
			e.executionId === session.executionId,
	)
	const canRetry =
		!!tailEntryId &&
		!unverified &&
		(session.status === 'error' || session.status === 'interrupted')
	const seen = new Set<string>()
	const proposalCard = (proposal: CrewProposalDto) => {
		const id = proposal.proposalId
		seen.add(id)
		return (
			<Proposal
				key={id}
				proposal={proposal}
				decision={
					items.find((item) => item.proposalId === id)?.decisionRef ??
					(target.decisionRef?.proposalId === id &&
					items.some((item) => item.itemId === target.decisionRef?.itemId)
						? target.decisionRef
						: undefined)
				}
				receipt={receipts.get(id)}
				busy={busy}
				batchId={target.proposalId === id ? target.batchId : batches.get(id)}
				run={run}
			/>
		)
	}
	if (detail.nextBeforeSeq)
		messages.push({
			id: 'previous',
			sender: 'system',
			slot: (
				<div className={s.moreRow}>
					<Button variant="ghost" onClick={more}>
						{t('加载较早消息')}
					</Button>
				</div>
			),
		})
	const reads: SessionEntryDto[] = []
	function flush() {
		if (!reads.length) return
		messages.push({
			id: reads[0].entryId,
			sender: 'system',
			kind: 'tool',
			text:
				reads.length > 1
					? t('查看了 {{count}} 项资料', { count: reads.length })
					: display(reads[0].displaySummary, t('查看了资料')),
		})
		reads.length = 0
	}
	const changes = new Map<string, SessionEntryDto[]>()
	let latestReview: SessionEntryDto | undefined
	if (role === 'reviewer' && session.anchorKind === 'chapter') {
		for (const entry of entries) {
			if (entry.card?.kind !== 'review') continue
			latestReview = entry
			if (entry.card.status !== 'warning') continue
			const key = entry.executionId ?? entry.entryId
			const group = changes.get(key)
			if (group) group.push(entry)
			else changes.set(key, [entry])
		}
	}
	for (const entry of entries) {
		const { entryId, origin, thinkingDurationMs } = entry
		let { card } = entry
		const group =
			card?.status === 'warning' && card.kind === 'review'
				? changes.get(entry.executionId ?? entryId)
				: undefined
		if (group && group.length > 1 && card) {
			if (group.at(-1) !== entry) continue
			const summaries = new Set(group.map((row) => row.card?.summary))
			card = {
				...card,
				title:
					group.find((row) => row.actor === 'reviewer')?.card?.title ??
					card.title,
				summary: [...summaries].join(' '),
				fields: group.flatMap((row) => row.card?.fields ?? []),
			}
		}
		const reviewChapter =
			group && entry === latestReview ? session.anchorId : undefined
		const tool = entry.kind === 'tool' || entry.messageRole === 'toolResult'
		if (
			tool &&
			!entry.isError &&
			!card?.change &&
			!card?.error &&
			!card?.fields?.some((f) => f.citation) &&
			/^(?:查看|读取|查找|搜索|检索|已读)/.test(
				entry.displaySummary ?? card?.summary ?? '',
			)
		) {
			reads.push(entry)
			continue
		}
		flush()
		const originLabel =
			origin === 'producer'
				? t('制片介入')
				: origin === 'pipeline'
					? t('流程派发')
					: undefined
		if (thinkingDurationMs)
			messages.push({
				id: 'thought:' + entryId,
				sender: 'system',
				text: t('思考 {{seconds}} 秒', {
					seconds: Math.ceil(thinkingDurationMs / 1000),
				}),
			})
		const proposal = proposals.find((p) => p.entryId === entryId)
		const change = card?.change
		const err = card?.error
		const failedInput = err?.execution?.taskId
			? entries.find((e) => e.entryId === err.execution?.taskId)
			: undefined
		// Filter bare internal sync entries without user-facing cards or proposals.
		if (
			entry.kind === 'sync' &&
			!proposal &&
			!card &&
			!err &&
			!entry.isError &&
			(!entry.syncSummary || /^同步更新$/u.test(entry.syncSummary.trim()))
		)
			continue
		const rawText =
			entry.messageRole === 'user'
				? entry.text
				: display(
						tool
							? entry.displaySummary
							: (entry.syncSummary ??
									entry.compactionSummary ??
									entry.text ??
									entry.displaySummary),
					)
		const text =
			entry.kind === 'sync' && rawText && /^同步更新$/u.test(rawText.trim())
				? ''
				: rawText
		const sender =
			entry.messageRole === 'user' && origin !== 'pipeline'
				? 'user'
				: entry.messageRole === 'assistant' && !tool
					? 'assistant'
					: 'system'
		const slot = proposal ? (
			proposalCard(proposal)
		) : err || entry.isError ? (
			<ActionCard
				title={display(err?.title, t('执行失败'))}
				originLabel={originLabel}
				summary={
					<div className={s.decisionActions}>
						{display(err?.message, t('请检查设置后重试'))}{' '}
						{display(err?.suggestion)}
						{err?.actions.includes('verify_delivery') && (
							<Details summary={t('核对本次请求')} size="compact">
								<div data-execution-id={err.execution?.executionId}>
									{display(failedInput?.displaySummary ?? failedInput?.text)}
								</div>
								{t('交付情况未核实，请先核对服务商记录，避免重复发送。')}
							</Details>
						)}
						<div className={s.actions}>
							{(!err ||
								err.actions.includes('open_settings') ||
								err.actions.includes('switch_model')) && (
								<Button
									onClick={
										err?.code === 'rate_limited'
											? () => {
													closeWork(workId)
													go('/settings')
												}
											: settings
									}
								>
									{err?.code === 'rate_limited'
										? t('前往设置，调整制作高级选项')
										: t('这个成员的设置')}
								</Button>
							)}
						</div>
					</div>
				}
			/>
		) : card && card.kind !== 'proposal' ? (
			<ActionCard
				title={display(card.title, t('交付'))}
				originLabel={originLabel}
				summary={
					group ? (
						<div data-testid="review-instructions" className={s.reviewNotes}>
							{display(card.summary)}
							<ReviewNotes fields={card.fields} />
							{reviewChapter && (
								<Button
									variant="primary"
									onClick={() => {
										closeWork(workId)
										go('/script', {
											state: { position: { chapterId: reviewChapter } },
										})
									}}
								>
									{t('打开本章剧本')}
								</Button>
							)}
						</div>
					) : (
						display(card.summary)
					)
				}
				beforeText={change?.kind === 'text' ? (change.before ?? '') : undefined}
				afterText={change?.kind === 'text' ? change.after : undefined}
				beforeImage={
					change?.kind === 'image' && change.before
						? imageUrl(change.before)
						: undefined
				}
				afterImage={
					change?.kind === 'image' ? imageUrl(change.after) : undefined
				}
			/>
		) : null
		const quoteAction =
			sender === 'assistant' &&
			text &&
			!proposal &&
			!err &&
			!entry.isError &&
			!(card && card.kind !== 'proposal') ? (
				<Button
					variant="ghost"
					icon={Quote}
					onClick={() =>
						quote({
							body: text,
							label: CREW_ROLE_META[role].label,
							target: {
								kind: 'session_entry',
								id: entryId,
								revision: entry.seq,
							},
						})
					}
				>
					{t('引用')}
				</Button>
			) : undefined
		if (
			!text &&
			!slot &&
			!entry.attachments?.length &&
			!entry.citations?.length
		)
			continue
		const isToolProgress = sender === 'system' && tool && !slot && Boolean(text)
		messages.push({
			id: entryId,
			sender,
			kind: isToolProgress ? 'tool' : undefined,
			role: sender === 'assistant' ? role : undefined,
			text: entry.isError ? undefined : text,
			originLabel: sender === 'system' && slot ? undefined : originLabel,
			actions: quoteAction,
			slot:
				card?.fields?.some((f) => f.citation) ||
				entry.citations?.some((c) => 'citation' in c) ? (
					<>
						{slot}
						{card?.fields?.map((f) =>
							f.citation ? (
								<SourceLink
									key={f.label + JSON.stringify(f.citation)}
									workId={workId}
									label={display(f.label, t('引用'))}
									excerpt={display(f.value)}
									citation={f.citation}
								/>
							) : null,
						)}
						{entry.citations?.map((c) =>
							'citation' in c ? (
								<SourceLink
									key={c.label + JSON.stringify(c.citation)}
									workId={workId}
									label={display(c.label, t('引用'))}
									excerpt={c.excerpt}
									citation={c.citation}
								/>
							) : null,
						)}
					</>
				) : (
					slot
				),
			quote: entry.citations
				?.filter((c) => !('citation' in c))
				.map((c) => c.excerpt)
				.join(' · '),
			attachments: entry.attachments?.map((a) => ({
				id: a.relativePath,
				name: t('图片附件'),
				src: attachmentUrl(workId, a.relativePath),
			})),
		})
	}
	flush()
	for (const proposal of [...proposals, ...relatedProposals])
		if (!seen.has(proposal.proposalId))
			messages.push({
				id: proposal.proposalId,
				sender: 'system',
				slot: proposalCard(proposal),
			})
	if (
		target.item &&
		!target.item.decisionRef &&
		!(
			target.item.sourceKind === 'review_recovery' &&
			latestReview?.card?.status === 'warning'
		)
	)
		messages.push({
			id: target.item.itemId,
			sender: 'system',
			slot: (
				<ActionCard
					title={display(target.item.reason, t('需要处理'))}
					summary={display(target.item.impact)}
				/>
			),
		})
	if (delta || session.status === 'running')
		messages.push({
			id: 'stream',
			sender: 'assistant',
			role,
			streaming: true,
			text: display(delta),
		})
	if (canRetry)
		messages.push({
			id: 'tail',
			sender: 'system',
			text: session.status === 'error' ? t('执行失败') : t('已中断'),
			failed: session.status === 'error',
			interrupted: session.status === 'interrupted',
			retryLabel: t('重试尾轮'),
			retryDisabled: busy,
			onRetry: retry,
		})
	const lastId = entries.at(-1)?.entryId
	const pinned = useRef(true)
	const focused = target.proposalId
	useEffect(() => {
		const viewport = document.querySelector('[data-testid="message-scroll"]')
		if (!viewport) return
		let destination = focused
			? viewport
					.querySelector('[data-proposal-id="' + CSS.escape(focused) + '"]')
					?.closest('[data-testid="decision"]')
			: undefined
		let width = viewport.clientWidth
		let height = viewport.clientHeight
		const track = () => {
			if (width !== viewport.clientWidth || height !== viewport.clientHeight)
				return
			pinned.current =
				viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <
				viewport.clientHeight / 5
		}
		const observer = new ResizeObserver(() => {
			width = viewport.clientWidth
			height = viewport.clientHeight
			// The panel gets its final height only after the composer mounts.
			if (destination && height) {
				destination.scrollIntoView({ block: 'center' })
				destination = undefined
				track()
			} else if (pinned.current) viewport.scrollTop = viewport.scrollHeight
		})
		observer.observe(viewport)
		if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
		viewport.addEventListener('scroll', track)
		return () => {
			observer.disconnect()
			viewport.removeEventListener('scroll', track)
		}
	}, [focused])
	useEffect(() => {
		const viewport = document.querySelector('[data-testid="message-scroll"]')
		if (viewport && pinned.current && (lastId || delta))
			viewport.scrollTop = viewport.scrollHeight
	}, [lastId, delta])
	return (
		<MessageList
			testId="timeline"
			messages={messages}
			viewportTestId="message-scroll"
			empty={
				<p className={s.greeting}>
					{role === 'producer'
						? t('想改哪里？告诉我，我会和对应的成员一起处理。')
						: t('想怎么调整？')}
				</p>
			}
		/>
	)
}
