import type {
	CommandOutput,
	CrewProposalDto,
	DecisionRef,
	DecisionSelection,
	GatePart,
	SessionCitation,
	SessionEntryDto,
} from '@novelive/creator/contract'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { display, displayReply } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	ActionCard,
	Button,
	type ChatMessageItem,
	CREW_ROLE_META,
	DecisionCard,
	Details,
	ErrorNotice,
	MessageList,
	Textarea,
	ZoomTile,
} from '../../kit'
import { offerQuote } from '../../TextMenu'
import { Activity, type ActivityPart, cardActivity } from './Activity'
import { activityCompanions, type LiveActivity } from './activity-model'
import { attachmentUrl, call, imageUrl } from './api'
import { DecisionHistory } from './DecisionHistory'
import { failureDisplay } from './failureDisplay'
import { Handoff } from './Handoff'
import type { Decisions, Target } from './host'
import { useSessions } from './host'
import { ItemCard, itemEntry, itemProposal, ReviewNotes } from './ItemCard'
import { MemberCard } from './MemberCard'
import s from './Sessions.module.css'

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

function DecisionResult({
	result,
	proposal,
}: {
	result: Receipt
	proposal: CrewProposalDto
}) {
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
			<DecisionHistory result={result} proposal={proposal} />
			{held ? t('继续制作后执行') : display(result.summary, t('已处理'))} ·{' '}
			{t('写入 {{count}} 项，待处理 {{left}} 项', {
				count: writes.length,
				left: result.remainingItemIds.length,
			})}
			{labels.length > 0 && ` · ${labels.join(' / ')}`}
			{entry && (
				<div>
					{t('制作队列')} ·{' '}
					{entry.manualStop ? t('已停止') : states[entry.state]}
				</div>
			)}
			{result.status === 'unknown' && (
				<Button
					onClick={() => {
						const unknown = entry?.resumeRefs.filter(
							(ref) =>
								ref.resultUnknown &&
								result.executionIds.includes(ref.executionId),
						)
						const requestKey =
							unknown?.length === 1 ? unknown[0].requestKey : undefined
						closeWork(workId)
						go(
							'/queue?' +
								new URLSearchParams(
									requestKey ? { workId, requestKey } : { workId },
								),
						)
					}}
				>
					{t('去制作队列', { ns: 'studio' })}
				</Button>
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
	origin,
	decision,
	batchId,
	receipt,
	busy,
	run,
}: {
	proposal: CrewProposalDto
	origin: Target & { proposalNote?: string }
	decision?: DecisionRef
	batchId?: string
	receipt?: Receipt
	busy: boolean
	run: Run
}) {
	const { t } = useTranslation('sessions')
	const go = useNavigate()
	const { closeWork } = useSessions()
	const { workId, proposalId } = proposal
	const [reason, setReason] = useState(
		origin.proposalId === proposalId ? (origin.proposalNote ?? '') : '',
	)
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
	// 同一个造型待办只索引首个待定子项；其余卡按提案号查实际裁决对象。
	const otherLook =
		!decision &&
		proposal.actionKind === 'workflow.gate_approve' &&
		proposal.targetId === 'first_chapter_visual'
	const play = decision?.decisionKind === 'playtest'
	const view = (otherLook || decision?.gateId) && (
		<Button
			disabled={busy}
			onClick={() =>
				run(async () => {
					let ref = decision
					if (otherLook) {
						const canvas = await call('canvas.get', {
							workId,
							kind: 'visual_finalize',
						})
						ref = canvas.requiredParts?.find(
							(part) =>
								part.proposalId === proposalId && part.status === 'ready',
						)?.decisionRef
					}
					if (!ref) {
						fail(t('已变化'))
						return
					}
					if (picked) {
						const key = {
							workId,
							kind: 'review' as const,
							ownerId: ref.target.id,
							partId: ref.partId,
							baseRevision: ref.target.revision,
						}
						const { draft } = await call('crew.draft.get', key)
						await call('crew.draft.put', {
							...key,
							content: {
								...draft?.content,
								visual: {
									...draft?.content.visual,
									assetId: ref.target.id,
									candidateId: picked,
								},
							},
						})
					}
					const returnSession = {
						...origin,
						proposalId,
						decisionRef: ref,
						proposalNote: reason,
					}
					const { kind } = ref.target
					const section =
						kind === 'outline' || kind === 'illustrations'
							? kind
							: ref.decisionKind === 'choose_style' ||
									ref.decisionKind === 'accept_style'
								? 'style'
								: ref.decisionKind === 'choose_outfit' ||
										ref.decisionKind === 'accept_outfit'
									? 'characters'
									: undefined
					const chapterId = ref.target.chapterId
					closeWork(workId)
					if (section)
						go('/review/' + section, { state: { review: ref, returnSession } })
					else if (play)
						go('/player', {
							state: {
								player: { workId, chapterId: chapterId ?? ref.target.id },
								returnSession,
							},
						})
					else go('/studio', { state: { chapterId, returnSession } })
				})
			}
		>
			{play ? t('试玩本章') : t('查看内容')}
		</Button>
	)
	const choice =
		result?.history &&
		{
			approve: t('你已同意'),
			return: t('你已退回'),
			reject: t('你已拒绝'),
		}[result.decision]
	const statusTone = result?.history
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
				result?.status === 'unknown'
					? [choice, t('结果不明')].filter(Boolean).join(' · ')
					: (choice ?? statuses[proposal.status])
			}
			statusTone={statusTone}
			receipt={result && <DecisionResult result={result} proposal={proposal} />}
			actions={
				!result &&
				proposal.status === 'pending' &&
				(decision || otherLook) &&
				(decision ? (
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
										<ZoomTile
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
							{view}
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
				) : (
					<>
						{view}
						{error && <ErrorNotice error={{ message: error }} />}
					</>
				))
			}
		/>
	)
}

type Props = Decisions & {
	detail: CommandOutput<'session.get'>
	target: Target
	positions: Map<string, number>
	delta: string
	activity?: LiveActivity
	queueEntry?: CommandOutput<'crew.queue'>['entries'][number]
	more: () => void
	busy: boolean
	run: Run
	quote: (quote: SessionCitation) => void
	settings: () => void
	switchModel: (
		resume: () => void,
		require: { larger: boolean; vision: boolean },
	) => void
}
export function Timeline({
	detail,
	target,
	positions,
	delta,
	activity,
	queueEntry,
	more,
	items,
	receipts,
	batches,
	busy,
	run,
	quote,
	settings,
	switchModel,
}: Props) {
	const { t } = useTranslation('sessions')
	const { SourceLink, closeWork } = useSessions()
	const go = useNavigate()
	const { session, entries, proposals, relatedProposals } = detail
	const { role, sessionId, workId, tailEntryId } = session
	const messages: ChatMessageItem[] = []
	const current = items.filter(
		(i) => i.sessionId === sessionId && !i.decisionRef,
	)
	const linked = new Map(current.map((i) => [i, itemEntry(entries, i)]))
	const need = current.find(
		(i) =>
			i.itemId === target.item?.itemId &&
			i.failedAttemptId === target.item?.failedAttemptId,
	)
	const destination = useRef<HTMLDivElement>(null)
	const interrupted =
		session.status === 'error' || session.status === 'interrupted'
	const currentExecution = session.executionId
	const tailFailure =
		interrupted &&
		!session.delegation &&
		entries.findLast(
			(e) =>
				(e.card?.error || e.card?.status === 'error') &&
				(e.card?.error?.execution?.executionId ?? e.executionId) ===
					currentExecution,
		)
	const retrySession = () =>
		run(async () => {
			if (tailEntryId)
				await call('session.retry', {
					workId,
					sessionId,
					tailEntryId,
					interruptedExecutionId: currentExecution,
				})
		}, t('这次中断已不再可继续，请刷新会话。'))
	const canRetry =
		interrupted &&
		!session.delegation &&
		Boolean(tailEntryId) &&
		!current.some(
			(item) =>
				(item.sourceKind === 'interruption' || item.sourceKind === 'request') &&
				(item.target.id === currentExecution ||
					item.sourceId === currentExecution),
		)

	const seen = new Set<string>()
	const proposalCard = (proposal: CrewProposalDto) => {
		const id = proposal.proposalId
		seen.add(id)
		return (
			<Proposal
				key={id}
				proposal={proposal}
				origin={{ ...target, sessionId, role }}
				decision={
					items.find((item) => item.proposalId === id)?.decisionRef ??
					(proposal.status === 'pending' &&
					target.decisionRef?.proposalId === id &&
					items.some((item) => item.itemId === target.decisionRef?.itemId)
						? target.decisionRef
						: undefined)
				}
				receipt={receipts.get(id)}
				busy={busy}
				batchId={
					(target.proposalId === id && target.batchId) ||
					proposal.batchId ||
					batches.get(id)
				}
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
	const companions = activityCompanions(entries)
	let parts: ActivityPart[] = []
	function flush() {
		if (!parts.length) return
		messages.push({
			id: parts[0].id,
			sender: 'system',
			slot: <Activity workId={workId} parts={parts} />,
		})
		parts = []
	}

	function thought(
		id: string,
		duration?: number,
		summary?: string,
		live = false,
	) {
		const text = displayReply(summary).trim()
		if (duration === undefined && !text) return
		parts.push({
			id: `thought:${id}`,
			kind: 'thinking',
			title:
				duration === undefined
					? t('思考')
					: t('思考 {{seconds}} 秒', {
							seconds: Math.ceil(duration / 1000),
						}),
			summary: text,
			live,
		})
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
	for (const [index, entry] of entries.entries()) {
		const { entryId, origin, thinkingDurationMs, thinkingSummary } = entry
		if (entry.executionId !== entries[index - 1]?.executionId) flush()
		if (entry.handoff) {
			flush()
			messages.push({
				id: entryId,
				sender: 'system',
				slot: <Handoff workId={workId} link={entry.handoff} />,
			})
			continue
		}
		let { card } = entry
		if (card?.kind === 'member_card' && card.status === 'success') {
			flush()
			messages.push({
				id: entryId,
				sender: 'system',
				slot: (
					<MemberCard
						workId={workId}
						card={card}
						items={items}
						busy={busy}
						run={run}
					/>
				),
			})
			continue
		}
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
		if (companions.hidden.has(entryId)) continue
		if (thinkingSummary || thinkingDurationMs !== undefined)
			thought(entryId, thinkingDurationMs, thinkingSummary)
		if (entry.activity) {
			const { proposalId } = entry.activity
			const diff = proposalId ? companions.changes.get(proposalId) : undefined
			if (diff && proposalId) seen.add(proposalId)
			const change = diff?.change
			parts.push({
				...entry.activity,
				id: entryId,
				extra:
					diff && change ? (
						<ActionCard
							title={display(diff.title)}
							summary={display(diff.summary)}
							beforeText={
								change.kind === 'text' ? (change.before ?? '') : undefined
							}
							afterText={change.kind === 'text' ? change.after : undefined}
							beforeImage={
								change.kind === 'image' && change.before
									? imageUrl(change.before)
									: undefined
							}
							afterImage={
								change.kind === 'image' ? imageUrl(change.after) : undefined
							}
						/>
					) : undefined,
			})
			continue
		}
		if (
			card &&
			!card.error &&
			card.status !== 'error' &&
			!card.change &&
			!entry.isError &&
			!card.actions?.length &&
			(card.kind === 'tool_progress' ||
				card.kind === 'tool_result' ||
				card.kind === 'sync_notice')
		) {
			parts.push(cardActivity(entryId, card))
			continue
		}
		if (
			entry.kind === 'sync' &&
			!card &&
			!entry.isError &&
			entry.syncSummary &&
			!/^同步更新$/u.test(entry.syncSummary.trim()) &&
			entry.syncKind === 'crew_sync_report'
		) {
			parts.push({
				id: entryId,
				kind: 'sync',
				layout: 'fields',
				title: entry.syncTitle || t('同步进展'),
				rows: [{ label: entry.syncSummary }],
			})
			continue
		}
		const originLabel =
			origin === 'producer'
				? t('制片介入')
				: origin === 'pipeline'
					? t('流程派发')
					: undefined
		const proposal = proposals.find((p) => p.entryId === entryId)
		const change = card?.change
		const err = card?.error
		const failure =
			card?.status === 'error' || err || entry.isError
				? failureDisplay(entry)
				: undefined
		const executionId = err?.execution?.executionId ?? entry.executionId
		const attached = current.filter((item) => linked.get(item) === entry)
		const live =
			tailFailure === entry ||
			(interrupted &&
				!session.delegation &&
				attached.some(
					(item) =>
						item.sourceKind === 'interruption' || item.sourceKind === 'request',
				))
		const requestKeys = attached.flatMap((item) =>
			item.sourceKind === 'request'
				? [item.sourceId]
				: item.ownerRoute.requestKey
					? [item.ownerRoute.requestKey]
					: [],
		)
		const queueRef =
			queueEntry?.resumeRefs.find(
				(ref) =>
					ref.requestKey !== undefined && requestKeys.includes(ref.requestKey),
			) ?? queueEntry?.resumeRefs.find((ref) => ref.executionId === executionId)
		const blocked = Boolean(
			queueRef?.resultUnknown || err?.actions.includes('verify_delivery'),
		)
		const textRequest =
			blocked && queueRef?.requestKind === 'text' && queueRef.requestKey
				? { requestKey: queueRef.requestKey, executionId: queueRef.executionId }
				: undefined
		const production =
			attached.some((item) => item.sourceKind === 'interruption') ||
			(Boolean(queueRef) &&
				!queueRef?.requestKey &&
				queueEntry?.productionRequested === true)
		const resumeChapter =
			queueRef?.chapterId ??
			attached.find((item) => item.chapterId)?.chapterId ??
			(production && session.anchorKind === 'chapter'
				? session.anchorId
				: undefined)
		const continueWork = textRequest
			? () =>
					run(async () => {
						await call('crew.request.retry', { workId, ...textRequest })
					})
			: production
				? () =>
						run(async () => {
							const result = await call('crew.resume', {
								workId,
								chapterId: resumeChapter,
							})
							if (!result.resumed) {
								const reason = result.queue.entries.find(
									(row) => row.workId === workId,
								)?.reason
								throw {
									code: 'invalid_config',
									message: reason
										? display(reason)
										: t('未能继续制作，请检查此步骤的待办或当前状态。'),
								}
							}
						})
				: canRetry
					? retrySession
					: undefined
		const canContinue =
			live &&
			continueWork &&
			(!blocked || textRequest) &&
			(production || textRequest || failure?.retry)

		const failedInput = err?.execution?.taskId
			? entries.find((e) => e.entryId === err.execution?.taskId)
			: undefined
		// Filter bare internal sync entries without user-facing cards or proposals.
		if (
			entry.kind === 'sync' &&
			entry.messageRole !== 'user' &&
			!proposal &&
			!card &&
			!err &&
			!entry.isError &&
			(!entry.syncSummary || /^同步更新$/u.test(entry.syncSummary.trim()))
		)
			continue
		// The workflow prompt follows its receipt. Keep images and citations,
		// but don't repeat the same summary for the recipient's same execution.
		const prior = entries[index - 1]
		const repeatsHandoff =
			entry.executionId &&
			prior?.executionId === entry.executionId &&
			prior.handoff?.to.sessionId === sessionId &&
			prior.handoff.summary === entry.displaySummary
		const rawText =
			entry.messageRole === 'user'
				? repeatsHandoff
					? ''
					: entry.text
				: entry.kind === 'message' &&
						entry.messageRole === 'assistant' &&
						!entry.isError &&
						!entry.displaySummary
					? displayReply(entry.text)
					: display(
							tool
								? entry.displaySummary
								: (entry.syncSummary ??
										entry.compactionSummary ??
										entry.text ??
										entry.displaySummary),
						)
		const text =
			entry.kind === 'sync' &&
			entry.messageRole !== 'user' &&
			rawText &&
			/^同步更新$/u.test(rawText.trim())
				? ''
				: rawText
		const sender =
			entry.messageRole === 'user' && origin !== 'pipeline'
				? 'user'
				: entry.messageRole === 'assistant' && !tool
					? 'assistant'
					: 'system'
		const content = proposal ? (
			proposalCard(proposal)
		) : failure && !live ? (
			<Details
				summary={t('历史失败：{{name}}', {
					name: failure.title || t('执行失败'),
				})}
				size="compact"
			>
				{failure.message || failure.suggestion}
			</Details>
		) : failure ? (
			<ActionCard
				title={failure.title || t('执行失败')}
				originLabel={originLabel}
				summary={
					<div className={s.decisionActions}>
						{[
							failure.operation &&
								t('操作：{{name}}', { name: failure.operation }),
							failure.target && t('目标：{{name}}', { name: failure.target }),
							failure.step && t('制作步骤：{{name}}', { name: failure.step }),
							failure.statusCode && 'HTTP ' + failure.statusCode,
						]
							.filter(Boolean)
							.join(' · ')}
						{failure.message &&
							!(failure.details && err?.code === 'network_error') && (
								<div>{failure.message}</div>
							)}
						{failure.suggestion && !textRequest && (
							<div>{failure.suggestion}</div>
						)}
						{!textRequest && attached.find((item) => item.impact) && (
							<div>{display(attached.find((item) => item.impact)?.impact)}</div>
						)}
						{textRequest && (
							<div>
								{t(
									'只继续未交付的文字请求，已完成内容会保留。重发可能产生额外用量。',
								)}
							</div>
						)}
						{failure.details && (
							<Details summary={t('恢复详情')} size="compact">
								{err?.code === 'network_error' && <div>{failure.message}</div>}
								{failure.details.provider && (
									<div>
										{t('供应商：{{name}}', {
											name: display(failure.details.provider),
										})}
									</div>
								)}
								{failure.details.model && (
									<div>
										{t('模型：{{name}}', {
											name: display(failure.details.model),
										})}
									</div>
								)}
								{failure.details.phase && (
									<div>
										{t('中断阶段：{{phase}}', {
											phase:
												new Map([
													['first', t('等待首个输出')],
													['thinking', t('思考')],
													['text', t('正文')],
													['tool', t('工具参数')],
												]).get(failure.details.phase) ?? t('模型请求'),
										})}
									</div>
								)}
								{failure.details.attempts !== undefined && (
									<div>
										{t('请求次数：{{count}}', {
											count: failure.details.attempts,
										})}
									</div>
								)}
								{failure.details.elapsedMs !== undefined && (
									<div>
										{t('用时：{{seconds}} 秒', {
											seconds: new Intl.NumberFormat().format(
												failure.details.elapsedMs / 1000,
											),
										})}
									</div>
								)}
								{failure.details.requestId && (
									<div>
										{t('安全请求编号：{{id}}', {
											id: display(failure.details.requestId),
										})}
									</div>
								)}
								{failure.details.draft && (
									<>
										<strong>{t('已保留的未完成草稿')}</strong>
										<div>{display(failure.details.draft)}</div>
									</>
								)}
							</Details>
						)}

						{blocked && !textRequest && (
							<Details summary={t('核对本次请求')} size="compact">
								<div data-execution-id={executionId}>
									{display(failedInput?.displaySummary ?? failedInput?.text)}
								</div>
								{t('交付情况未核实，请先核对服务商记录，避免重复发送。')}
							</Details>
						)}
						<div className={s.actions}>
							{canContinue && (
								<Button
									variant="primary"
									disabled={busy}
									onClick={continueWork}
								>
									{t('继续这次工作')}
								</Button>
							)}
							{failure.settings &&
								(!blocked || textRequest || err?.code === 'auth_failed') &&
								(err?.actions.includes('switch_model') &&
								err.code !== 'auth_failed' &&
								continueWork ? (
									<Button
										disabled={busy}
										onClick={() =>
											switchModel(continueWork, {
												larger: err.code === 'context_overflow',
												vision:
													err.code === 'model_unsupported' &&
													role === 'art_supervisor',
											})
										}
									>
										{t('切换模型后继续')}
									</Button>
								) : (
									<Button
										disabled={busy}
										onClick={() => {
											const provider =
												failure.details?.providerId ?? failure.details?.provider
											if (provider || err?.code === 'auth_failed') {
												closeWork(workId)
												go(
													'/settings/models' +
														(provider
															? '?' + new URLSearchParams({ provider })
															: ''),
												)
											} else if (
												err?.code === 'tool_error' &&
												err.actions.includes('open_settings')
											) {
												closeWork(workId)
												go('/work-settings')
											} else settings()
										}}
									>
										{failure.details?.provider || err?.code === 'auth_failed'
											? t('检查供应商设置')
											: t('这个成员的设置')}
									</Button>
								))}
							{err?.code === 'content_policy' && resumeChapter && (
								<Button
									onClick={() => {
										closeWork(workId)
										go('/script', {
											state: { position: { chapterId: resumeChapter } },
										})
									}}
								>
									{t('打开本章剧本')}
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
		const slot = attached.length ? (
			<div ref={need && attached.includes(need) ? destination : undefined}>
				{content}
				{attached
					.filter(
						(item) =>
							!(
								canContinue &&
								(item.sourceKind === 'interruption' ||
									item.sourceKind === 'request')
							),
					)
					.map((item) => (
						<ItemCard
							key={item.itemId}
							item={item}
							attached={Boolean(content)}
							verifiedDetails={err?.actions.includes('verify_delivery')}
						/>
					))}
			</div>
		) : (
			content
		)
		if (
			!text &&
			!slot &&
			!entry.attachments?.length &&
			!entry.citations?.length
		)
			continue
		// 只有真正渲染的发言或卡片才截断过程；纯工具调用消息不占行。
		flush()
		const isToolProgress = sender === 'system' && tool && !slot && Boolean(text)
		messages.push({
			id: entryId,
			sender,
			kind: isToolProgress ? 'tool' : undefined,
			role: sender === 'assistant' ? role : undefined,
			text: failure ? undefined : text,
			originLabel: sender === 'system' && slot ? undefined : originLabel,
			onTextMenu:
				!session.delegation &&
				sender !== 'system' &&
				!card &&
				!proposal &&
				!failure
					? (event) =>
							offerQuote(event, (excerpt, startOffset) =>
								quote({
									label:
										sender === 'user' ? t('我') : CREW_ROLE_META[role].label,
									target: {
										kind: 'session_entry',
										id: entryId,
										revision: entry.seq,
									},
									excerpt,
									startOffset,
									endOffset: startOffset + excerpt.length,
								}),
							)
					: undefined,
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
	for (const proposal of [...proposals, ...relatedProposals])
		if (!seen.has(proposal.proposalId)) {
			flush()
			messages.push({
				id: proposal.proposalId,
				sender: 'system',
				slot: proposalCard(proposal),
			})
		}
	// 有实际会话但当时没落错误卡（如进程被终止），由仍有效的事项提供操作。
	for (const item of current) {
		if (linked.get(item)) continue
		const pendingText =
			item.sourceKind === 'request' &&
			queueEntry?.resumeRefs.find(
				(ref) => ref.requestKind === 'text' && ref.requestKey === item.sourceId,
			)
		flush()
		messages.push({
			id: item.itemId,
			sender: 'system',
			slot: (
				<div ref={item === need ? destination : undefined}>
					<ItemCard
						item={item}
						resumeText={
							pendingText
								? () =>
										run(async () => {
											await call('crew.request.retry', {
												workId,
												executionId: pendingText.executionId,
												requestKey: item.sourceId,
											})
										})
								: undefined
						}
						busy={busy}
					/>
				</div>
			),
		})
	}
	if (session.status === 'running') {
		if (session.executionId !== entries.at(-1)?.executionId) flush()
		if (activity?.thinkingDurationMs !== undefined)
			thought('stream', activity.thinkingDurationMs, undefined, true)
		if (activity?.card)
			parts.push({ ...cardActivity('running', activity.card), live: true })
	}
	flush()
	if (activity?.recovery) {
		const { state, attempt, limit } = activity.recovery
		messages.push({
			id: 'stream-recovery',
			sender: 'system',
			text:
				state === 'retrying'
					? t('正在尝试恢复（{{attempt}}/{{limit}}）', { attempt, limit })
					: t('已恢复，继续原有工作'),
		})
	}
	if (
		session.status === 'running' &&
		activity?.recovery?.state !== 'retrying' &&
		((!activity?.card && activity?.thinkingDurationMs === undefined) || delta)
	)
		messages.push({
			id: 'stream',
			sender: 'assistant',
			role,
			streaming: true,
			text: displayReply(delta),
		})
	if (canRetry && !tailFailure)
		messages.push({
			id: 'tail',
			sender: 'system',
			text: session.status === 'error' ? t('执行失败') : t('已中断'),
			failed: session.status === 'error',
			interrupted: session.status === 'interrupted',
			retryLabel: t('继续这次工作'),
			retryDisabled: busy,
			onRetry: retrySession,
		})
	const lastId = entries.at(-1)?.entryId
	const pinned = useRef(true)
	const focusItem = need?.itemId
	useLayoutEffect(() => {
		const viewport = document.querySelector<HTMLElement>(
			'[data-testid="message-scroll"]',
		)
		if (!viewport) return
		const key = `${workId}:${sessionId}`
		const focused = itemProposal(target)
		let anchor = focused
			? viewport
					.querySelector(`[data-proposal-id="${CSS.escape(focused)}"]`)
					?.closest('[data-testid="decision"]')
			: focusItem
				? destination.current
				: null
		let restore = anchor ? undefined : positions.get(key)
		pinned.current = restore === undefined && !anchor
		let layout = ''
		const trackHost = viewport.parentElement
		const release = () => {
			anchor = undefined
		}
		const onPointer = (event: PointerEvent) => {
			// 仅拖动自定义滚动条让出定位；卡内点选、同意后仍跟踪同卡的回执。
			if (!viewport.contains(event.target as Node)) release()
		}
		const onKey = (event: KeyboardEvent) => {
			if (
				['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(
					event.key,
				)
			)
				release()
		}
		let width = viewport.clientWidth
		let height = viewport.clientHeight
		const track = () => {
			if (width !== viewport.clientWidth || height !== viewport.clientHeight)
				return
			if (anchor) return
			const bottom = viewport.scrollHeight - viewport.scrollTop - height <= 1
			if (bottom && restore !== undefined && viewport.scrollTop < restore)
				return
			restore = undefined
			pinned.current = bottom
			// 卸载时输入区可能已移除，浏览器会先把靠近底部的位置截短。
			if (bottom) positions.delete(key)
			else positions.set(key, viewport.scrollTop)
		}
		const observer = new ResizeObserver(() => {
			width = viewport.clientWidth
			height = viewport.clientHeight
			// 输入区和候选图分批布局。只响应卡片自身及之前的尺寸变化，
			// 不随尾部新消息重定位；用户翻阅后归还滚动控制。
			if (anchor && height) {
				const receipt = anchor.querySelector('[data-testid="receipt"]')
				const rect = (receipt ?? anchor).getBoundingClientRect()
				const top = Math.round(
					rect.top - viewport.getBoundingClientRect().top + viewport.scrollTop,
				)
				const next = [width, height, top, rect.height].join(':')
				if (layout === next) return
				layout = next
				const gap = height - rect.height
				viewport.scrollTop = top - (gap < 0 ? gap : gap / 2)
				positions.set(key, viewport.scrollTop)
			} else if (restore !== undefined) {
				viewport.scrollTop = restore
				if (viewport.scrollTop >= restore) restore = undefined
			} else if (pinned.current) viewport.scrollTop = viewport.scrollHeight
		})
		observer.observe(viewport)
		if (anchor) observer.observe(anchor)
		if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
		viewport.addEventListener('scroll', track)
		viewport.addEventListener('wheel', release)
		viewport.addEventListener('touchmove', release)
		viewport.addEventListener('keydown', onKey)
		trackHost?.addEventListener('pointerdown', onPointer)
		return () => {
			observer.disconnect()
			viewport.removeEventListener('scroll', track)
			viewport.removeEventListener('wheel', release)
			viewport.removeEventListener('touchmove', release)
			viewport.removeEventListener('keydown', onKey)
			trackHost?.removeEventListener('pointerdown', onPointer)
		}
	}, [target, focusItem, positions, workId, sessionId])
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
