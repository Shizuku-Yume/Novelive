import type {
	CommandInput,
	CommandOutput,
	MaskedConfig,
	SessionCitation,
	SessionSummaryDto,
} from '@novelive/creator/contract'
import { CircleStop, List, Settings } from 'lucide-react'
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { humanizeError } from '../../format/errors'
import {
	Banner,
	Button,
	Card,
	ChatPanel,
	CREW_ROLE_META,
	IconButton,
	ScrollArea,
	Skeleton,
	usePresence,
	useRetained,
	useToast,
	ZoomTile,
} from '../../kit'
import { refreshAssetCandidates } from '../candidates'
import { Binding, configErrorLabel, RolePrompt } from '../settings'
import { advanceActivity, type LiveActivity } from './activity-model'
import { call, listen, openItems } from './api'
import { appendCitations, Draft } from './Draft'
import { Context, locate, type SessionLink, type Target } from './host'
import { itemEntry, itemProposal, openItemAction } from './ItemCard'
import { stripRolePrefix } from './presentation'
import s from './Sessions.module.css'
import { SwitchList } from './SwitchList'
import { Timeline } from './Timeline'

export function SessionsProvider({
	children,
	SourceLink,
}: {
	children: ReactNode
	SourceLink: SessionLink
}) {
	const [request, setRequest] = useState<{
		target: Target
		max: boolean
		writing?: Promise<string>
	}>()
	const [positions] = useState(() => new Map<string, number>())
	const toast = useToast()
	const go = useNavigate()
	const open = useCallback(
		({ citations, authority, stageFrame, ...target }: Target) => {
			if (target.item) {
				target.sessionId ??= target.item.sessionId
				if (!target.sessionId) {
					setRequest(undefined)
					openItemAction(go, target.item)
					return
				}
			}
			// 对外只保留目的地，返回来源页时不会重放已消费的选区动作。
			const writing =
				citations?.length || authority || stageFrame
					? appendCitations(
							{ ...target, authority, stageFrame },
							citations ?? [],
							toast,
						)
					: undefined
			setRequest((from) => ({ target, writing, max: from?.max ?? false }))
		},
		[toast, go],
	)
	const { pathname } = useLocation()
	useEffect(() => {
		// 书库、设置这些页面不属于哪部作品，会话留着只会盖住右边的按钮。
		if (/^\/(?:create|library|settings|styles|usage)?(?:\/|$)/.test(pathname))
			setRequest(undefined)
	}, [pathname])
	const visible = request !== undefined
	const { mounted } = usePresence(visible)
	const shown = useRetained(request, visible)
	const target = shown?.target
	const closeWork = useCallback(
		(workId: string) =>
			setRequest((old) => (old?.target.workId === workId ? undefined : old)),
		[],
	)
	return (
		<Context.Provider
			value={{ SourceLink, open, closeWork, active: request?.target }}
		>
			{children}
			{mounted && target && (
				<Panel
					key={[
						target.workId,
						target.role,
						target.sessionId,
						target.anchorId,
						target.item?.itemId,
						target.proposalId,
						target.focus?.id,
					].join(':')}
					target={target}
					positions={positions}
					visible={visible}
					max={shown.max}
					setMax={(max) => setRequest((from) => from && { ...from, max })}
					writing={shown.writing}
					close={() => setRequest(undefined)}
				/>
			)}
		</Context.Provider>
	)
}

type Receipt = CommandOutput<'crew.decision'>
async function snapshot(target: Target, sessionId: string, limit: number) {
	const { workId } = target
	const [detail, items, history] = await Promise.all([
		call('session.get', { workId, sessionId, limit }),
		openItems(workId),
		call('events.list', { scope: 'work', scopeId: workId, afterSeq: 0 }),
	])
	// 从尾页沿游标补到原卡，保留它之后的真实消息；不把历史提案再拼到尾部。
	const proposalId = itemProposal(target)
	const item = items.find(
		(i) => i.itemId === target.item?.itemId && i.sessionId === sessionId,
	)
	while (
		detail.nextBeforeSeq &&
		(proposalId
			? !detail.proposals.some((p) => p.proposalId === proposalId)
			: item &&
				(item.ownerRoute.cardId ||
					item.failedAttemptId ||
					item.sourceKind === 'review_recovery') &&
				!itemEntry(detail.entries, item))
	) {
		const page = await call('session.get', {
			workId,
			sessionId,
			beforeSeq: detail.nextBeforeSeq,
			limit: 50,
		})
		detail.entries.unshift(...page.entries)
		detail.proposals.unshift(...page.proposals)
		detail.nextBeforeSeq = page.nextBeforeSeq
	}
	const queueEntry =
		item ||
		detail.session.status === 'error' ||
		detail.session.status === 'interrupted'
			? (await call('crew.queue', {})).entries.find(
					(entry) => entry.workId === workId,
				)
			: undefined
	const receipts = new Map<string, Receipt>()
	const batches = new Map<string, string>()
	const painting = new Map<string, string>()
	for (const { event } of history.events) {
		if (event.type === 'crew.reworkChanged' && event.payload.proposalId)
			batches.set(event.payload.proposalId, event.payload.batchId)
		if (event.type === 'workflow.assetChanged') {
			const { attemptId, status, sessionId: owner, assetId } = event.payload
			if (owner === sessionId && status === 'painting')
				painting.set(attemptId, assetId)
			else painting.delete(attemptId)
		}
	}
	const relevant = new Set(
		[...detail.proposals, ...detail.relatedProposals].map((p) => p.proposalId),
	)
	if (relevant.size) {
		const page = await call('crew.decisions', {
			workId,
			proposalIds: [...relevant],
		})
		for (const receipt of page) receipts.set(receipt.proposalId, receipt)
	}
	return { detail, items, receipts, batches, painting, queueEntry }
}
function Panel({
	max,
	setMax,
	target,
	positions,
	writing,
	visible,
	close,
}: {
	target: Target
	positions: Map<string, number>
	max: boolean
	setMax: (max: boolean) => void
	writing?: Promise<string>
	visible: boolean
	close: () => void
}) {
	const { workId } = target
	const { t } = useTranslation('sessions')
	const [view, setView] = useState<'list' | 'roles' | 'settings' | 'chat'>(
		target.settings ? 'settings' : 'chat',
	)
	const overStage = useLocation().pathname === '/player'
	const [data, setData] = useState<Awaited<ReturnType<typeof snapshot>>>()
	const [error, setError] = useState<string>()
	const [limit, setLimit] = useState(50)
	const [modelContinue, setModelContinue] = useState<{
		run: () => void
		require: { larger: boolean; vision: boolean }
		target: Target
	}>()
	const recoveryAction = useRef<typeof modelContinue>(undefined)
	useLayoutEffect(() => {
		if (
			!visible ||
			view !== 'settings' ||
			recoveryAction.current?.target !== target
		) {
			recoveryAction.current = undefined
			setModelContinue(undefined)
		}
	}, [visible, view, target])

	const [delta, setDelta] = useState('')
	const [activity, setActivity] = useState<LiveActivity>({})
	const [subscribed, setSubscribed] = useState<{ id: string; target: Target }>()
	const active = subscribed?.id
	const [version, setVersion] = useState(0)
	const [busy, setBusy] = useState(false)
	const refresh = useCallback(() => setVersion((n) => n + 1), [])
	const fail = useCallback(
		(reason: unknown) => setError(humanizeError(reason).message),
		[],
	)
	const [quote, setQuote] = useState<SessionCitation>()
	useEffect(() => {
		if (!visible) return
		let current = true
		let id: string | undefined
		const off = listen(({ event }) => {
			if (
				event.type === 'session.delta' &&
				event.payload.sessionId === id &&
				event.payload.workId === workId
			) {
				const { payload } = event
				const { textDelta, done, status, entrySeq, recovery } = payload
				if (entrySeq || done || recovery?.state === 'retrying') setDelta('')
				else if (textDelta) setDelta((text) => text + textDelta)
				if (
					entrySeq ||
					done ||
					status ||
					recovery ||
					payload.thinkingDurationMs ||
					payload.cards
				)
					setActivity((old) => advanceActivity(old, payload))
				if (status || done || entrySeq) refresh()
			} else if (event.type === 'crew.queueChanged') refresh()
			else if (
				(event.type === 'asset.candidatesChanged' ||
					event.type === 'crew.decisionChanged' ||
					event.type === 'crew.itemsChanged' ||
					event.type === 'workflow.assetChanged' ||
					event.type === 'asset.changed' ||
					event.type === 'crew.boardChanged' ||
					event.type === 'crew.reworkChanged') &&
				event.payload.workId === workId
			) {
				if (
					event.type === 'asset.changed' ||
					event.type === 'asset.candidatesChanged'
				)
					void refreshAssetCandidates(workId, event.payload.assetId)
				refresh()
			}
		})
		async function subscribe() {
			// 相同目标重新打开时 Panel 不会重挂载，也要退出切换列表。
			setView(
				target.settings && !writing && !target.item && !itemProposal(target)
					? 'settings'
					: 'chat',
			)
			const sessionId = await (writing ?? locate(target))
			if (!current) return
			id = sessionId
			setModelContinue(undefined)
			setDelta('')
			setActivity({})
			await call('session.subscribe', { workId, sessionId })
			if (current) setSubscribed({ id: sessionId, target })
		}
		void subscribe().catch(fail)
		return () => {
			current = false
			off()
			if (id)
				void call('session.unsubscribe', { workId, sessionId: id }).catch(fail)
		}
	}, [visible, target, writing, workId, refresh, fail])
	useEffect(() => {
		if (!visible || !active) return
		let live = true
		const timer = setTimeout(
			() => {
				snapshot(target, active, limit).then(
					(next) => {
						if (live) {
							setData(next)
							if (next.detail.session.status !== 'running') {
								setDelta('')
								setActivity((current) =>
									current.recovery?.state === 'recovered'
										? { recovery: current.recovery }
										: {},
								)
							}
						}
					},
					(reason) => {
						if (live) fail(reason)
					},
				)
			},
			version ? 50 : 0,
		)
		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [visible, target, active, version, limit, fail])
	const session = data?.detail.session
	const role = session?.role ?? target.role
	async function run(fn: () => Promise<void>, conflictHint?: string) {
		setError(undefined)
		setBusy(true)
		try {
			await fn()
		} catch (reason) {
			if (
				conflictHint &&
				typeof reason === 'object' &&
				reason &&
				'code' in reason &&
				reason.code === 'proposal_conflict'
			)
				setError(conflictHint)
			else fail(reason)
		} finally {
			setBusy(false)
			refresh()
		}
	}
	const decisionRef =
		target.decisionRef ??
		data?.items.find(
			(item) => item.proposalId && item.proposalId === target.proposalId,
		)?.decisionRef
	const header = (
		<>
			{view === 'chat' && session?.status === 'running' && (
				<IconButton
					icon={CircleStop}
					label={t('停止会话')}
					disabled={busy}
					onClick={() =>
						void run(async () => {
							const { aborted } = await call('session.abort', {
								workId,
								sessionId: session.sessionId,
							})
							if (!aborted) setError(t('会话已结束，未执行停止。'))
						})
					}
				/>
			)}
			<IconButton
				icon={List}
				label={view === 'list' ? t('返回会话') : t('切换会话')}
				aria-pressed={view === 'list'}
				variant={view === 'list' ? 'secondary' : 'ghost'}
				onClick={() => setView(view === 'list' ? 'chat' : 'list')}
			/>
			<IconButton
				icon={Settings}
				label={view === 'settings' ? t('返回会话') : t('这个成员的设置')}
				aria-pressed={view === 'settings'}
				variant={view === 'settings' ? 'secondary' : 'ghost'}
				onClick={() => setView(view === 'settings' ? 'chat' : 'settings')}
			/>
		</>
	)
	return (
		<ChatPanel
			open={visible}
			testId="shell-session"
			title={session?.delegation ? t('子助手') : CREW_ROLE_META[role].label}
			role={role}
			switchingRole={view === 'roles'}
			onSwitchRole={() => setView(view === 'roles' ? 'chat' : 'roles')}
			overStage={overStage}
			subtitle={
				view === 'chat' &&
				!target.focus &&
				stripRolePrefix(display(session?.title), CREW_ROLE_META[role].label)
			}
			maximized={max}
			onMaximizeChange={setMax}
			onClose={() => {
				recoveryAction.current = undefined
				close()
			}}
			headerExtra={header}
			footer={
				view === 'chat' &&
				!session?.delegation &&
				subscribed?.target === target &&
				data &&
				session && (
					<Draft
						key={session.sessionId}
						session={session}
						target={{ ...target, decisionRef }}
						focusInput={
							target.focusInput ||
							Boolean(writing) ||
							(target.page?.view === 'player' &&
								target.focus?.kind === 'sentence')
						}
						attempts={data.painting}
						quote={quote}
						clearQuote={() => setQuote(undefined)}
						refresh={refresh}
					/>
				)
			}
		>
			{error && (
				<div role="alert" className={s.bannerWrap}>
					<Banner kind="error">{error}</Banner>
				</div>
			)}
			{view === 'chat' &&
				overStage &&
				max &&
				target.page?.view === 'player' &&
				target.focus?.label && (
					<div className={s.frame}>
						{target.playback?.image && (
							<ZoomTile
								variant="scene"
								src={target.playback.image}
								alt={t('试玩定位')}
							/>
						)}
						<div className={s.frameText}>
							<strong>{target.playback?.speaker || t('试玩定位')}</strong>
							<span>{target.playback?.line || target.focus.label}</span>
						</div>
					</div>
				)}
			{view === 'settings' ? (
				<SettingsForm
					key={active ?? role}
					recoveryModel={modelContinue?.require}
					workId={workId}
					role={role}
					continueAfterSave={
						modelContinue &&
						(() => {
							if (recoveryAction.current !== modelContinue) return
							recoveryAction.current = undefined
							setModelContinue(undefined)
							setView('chat')
							modelContinue.run()
						})
					}
				/>
			) : view === 'list' || view === 'roles' ? (
				<SwitchList
					key={view}
					view={view}
					role={role}
					workId={workId}
					sessionId={active}
					busy={busy}
					run={run}
					onReturn={() => setView('chat')}
				/>
			) : data && session ? (
				<Timeline
					{...data}
					target={target}
					positions={positions}
					delta={delta}
					activity={activity}
					run={run}
					busy={busy}
					more={() => setLimit(data.detail.entries.length + 50)}
					quote={setQuote}
					settings={() => {
						recoveryAction.current = undefined
						setModelContinue(undefined)
						setView('settings')
					}}
					switchModel={(run, require) => {
						const action = { run, require, target }
						recoveryAction.current = action
						setModelContinue(action)
						setView('settings')
					}}
				/>
			) : (
				!error && <Skeleton />
			)}
		</ChatPanel>
	)
}

function SettingsForm({
	workId,
	role,
	continueAfterSave,
	recoveryModel,
}: Pick<SessionSummaryDto, 'workId' | 'role'> & {
	continueAfterSave?: () => void
	recoveryModel?: { larger: boolean; vision: boolean }
}) {
	const { t } = useTranslation('sessions')
	const [settings, setSettings] =
		useState<CommandOutput<'crew.roleSettings.get'>>()
	const [config, setConfig] = useState<MaskedConfig>()
	type Patch = CommandInput<'crew.roleSettings.save'>['patch']
	const [patch, setPatch] = useState<Patch>({})
	const [saving, setSaving] = useState(false)
	const [error, setError] = useState<string>()
	const [saved, setSaved] = useState(false)
	const mounted = useRef(false)
	useEffect(() => {
		mounted.current = true
		return () => {
			mounted.current = false
		}
	}, [])
	const change = (delta: Patch) => {
		setPatch({ ...patch, ...delta })
		setSaved(false)
	}
	useEffect(() => {
		Promise.all([
			call('crew.roleSettings.get', { workId, role }),
			call('config.get', {}),
		]).then(
			([view, current]) => {
				if ('configError' in current) {
					setError(configErrorLabel(current.configError.reason))
					return
				}
				setSettings(view)
				setConfig(current)
			},
			(reason) => setError(humanizeError(reason).message),
		)
	}, [workId, role])
	async function save() {
		if (!settings) return
		setSaving(true)
		setError(undefined)
		try {
			setSettings(
				await call('crew.roleSettings.save', {
					workId,
					role,
					revision: settings.revision,
					patch,
				}),
			)
			setPatch({})
			setSaved(true)
			if (mounted.current) continueAfterSave?.()
		} catch (reason) {
			setError(humanizeError(reason).message)
		} finally {
			setSaving(false)
		}
	}
	return (
		<ScrollArea className={s.scroll}>
			<div className={s.stack} data-testid="member-settings">
				{error && (
					<span role="alert" className={s.error}>
						{error}
					</span>
				)}
				{settings && config && (
					<>
						<Card padding="compact" className={s.memberGroup}>
							<strong className={s.heading}>{t('使用模型')}</strong>
							<span>
								{settings.effectiveBinding.actualModel ?? t('未分配模型')}
							</span>
							<Binding
								config={config}
								label={t('使用模型')}
								value={
									recoveryModel
										? patch.binding
										: patch.binding === undefined
											? settings.binding
											: patch.binding
								}
								empty={recoveryModel ? t('请选择可用模型') : t('跟随全局')}
								recovery={
									recoveryModel && {
										vision:
											recoveryModel.vision ||
											settings.effectiveBinding.capabilities.includes('vision'),
										minContext: recoveryModel.larger
											? (config.providers
													.find(
														(p) =>
															p.id === settings.effectiveBinding.providerId,
													)
													?.models.find(
														(m) =>
															m.id === settings.effectiveBinding.actualModel ||
															m.name === settings.effectiveBinding.actualModel,
													)?.contextWindow ?? 0) + 1
											: undefined,
									}
								}
								change={(binding) => change({ binding })}
							/>
						</Card>
						{!recoveryModel && (
							<Card padding="compact" className={s.memberGroup}>
								<RolePrompt
									compact
									view={settings}
									globalPrompt={
										config.production.roleSettings?.[role]?.systemPrompt
									}
									draft={patch.systemPrompt}
									onChange={(systemPrompt) => change({ systemPrompt })}
								/>
							</Card>
						)}
						<div className={s.actions}>
							<Button
								disabled={
									saving ||
									(continueAfterSave
										? !patch.binding
										: !Object.keys(patch).length)
								}
								onClick={() => void save()}
							>
								{continueAfterSave ? t('切换模型后继续') : t('保存')}
							</Button>
							{saved && (
								<span className={s.hint}>{t('已保存，下次请求生效')}</span>
							)}
						</div>
					</>
				)}
			</div>
		</ScrollArea>
	)
}
