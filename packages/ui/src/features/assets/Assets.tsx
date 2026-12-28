import type {
	CommandOutput,
	CrewItem,
	FailureBinding,
} from '@novelive/creator/contract'
import {
	Check,
	ChevronLeft,
	Image,
	Images,
	MessageCircle,
	Pencil,
	RotateCcw,
	SkipForward,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { display } from '../../format/display'
import { humanizeError, placeholderIssue } from '../../format/errors'
import { useJob } from '../../hooks/useJob'
import {
	Banner,
	Button,
	Card,
	Details,
	EmptyState,
	ErrorNotice,
	Pane,
	Skeleton,
	Spinner,
	StatusWord,
	Textarea,
	Tile,
	WorkbenchPage,
	ZoomTile,
} from '../../kit'
import {
	type Candidate,
	CandidateActions,
	candidateLabel,
	labelCandidate,
	useCandidates,
} from '../candidates'
import type { LibrarySelection } from '../library'
import { resolve, reviewStyles as s } from '../review'
import { useSessions } from '../sessions'
import { call, onCreatorEvent, thumbnail } from '../studio'
import a from './Assets.module.css'
import {
	type PictureData,
	useIssueLocations,
	useLabels,
	usePictures,
} from './api'

type Action = 'same' | 'rephrase' | 'change_visual' | 'skip' | 'usePlaceholder'
type Proposal = CommandOutput<'workflow.asset.proposeVisual'>
type Result = CommandOutput<'workflow.asset.skip'>
export function Assets({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	return selectedWork && !selectedWork.imported ? (
		<Page
			key={selectedWork.workId}
			workId={selectedWork.workId}
			title={selectedWork.title}
			back={back}
		/>
	) : (
		<Navigate to="/" replace />
	)
}
function Page({
	workId,
	title,
	back,
}: {
	workId: string
	title: string
	back: () => void
}) {
	const { t } = useTranslation('assets')
	const { data, refresh, error } = usePictures(workId)
	const [selected, select] = useState<CrewItem>()
	const { state } = useLocation()
	const item =
		selected ??
		(state?.itemId
			? data?.issues.find(
					(row) =>
						row.itemId === state.itemId &&
						row.failedAttemptId === state.attemptId &&
						row.groupId === state.groupId,
				)
			: data?.issues[0])
	if (!error && data && item)
		return (
			<Detail
				key={item.itemId + item.failedAttemptId}
				item={item}
				title={title}
				data={data}
				select={select}
				refresh={refresh}
				back={back}
			/>
		)
	return (
		<WorkbenchPage
			title={t('素材出错')}
			context={title}
			testId="asset-error"
			onBack={back}
			backLabel={t('返回制作台')}
		>
			{error ? (
				<Pane>
					<Button onClick={refresh}>{t('读取失败，重试')}</Button>
				</Pane>
			) : !data ? (
				<Pane>
					<Skeleton />
				</Pane>
			) : (
				<Pane>
					<EmptyState
						placement="page"
						icon={Images}
						title={t('素材出错')}
						text={
							state?.itemId
								? t('原出图尝试已失效，请查看最新事项。', { ns: 'alerts' })
								: t('没有待处理的出错图片')
						}
						actions={<Button onClick={back}>{t('返回制作台')}</Button>}
					/>
				</Pane>
			)}
		</WorkbenchPage>
	)
}
function Detail({
	item,
	title,
	data,
	select,
	refresh,
	back,
}: {
	item: CrewItem
	title: string
	data: PictureData
	select: (row: CrewItem) => void
	refresh: () => void
	back: () => void
}) {
	const { t } = useTranslation('assets')
	const { open } = useSessions()
	const navigate = useNavigate()
	const { run, busy } = useJob()
	const { label, uses } = useLabels(data)
	const locate = useIssueLocations(data, item.workId)
	const { workId, itemId, failedAttemptId, groupId, target } = item
	const assetId = target.id
	const asset = data.book.assets.find((a) => a.assetId === assetId)
	const picture = data.targets.find((a) => a.targetId === assetId)
	const {
		rows: candidates,
		error: candidateError,
		isLoading: candidatesLoading,
		refresh: refreshCandidates,
	} = useCandidates(workId, asset?.assetId)
	const [mode, change] = useState<Action>()
	const [text, edit] = useState('')
	const [plan, compare] = useState<Proposal>()
	const [result, complete] = useState<Result>()
	const [processing, wait] = useState(false)
	const [attempt, track] = useState<string>()
	const [failed, report] = useState(false)
	const current = data.issues.find(
		(x) => x.itemId === itemId && x.failedAttemptId === failedAttemptId,
	)
	const latest = data.issues.find((x) => x.itemId === itemId)
	// 画出来了但没用上的图：直接摆出来，每张都能当场采用。
	const offers = candidates
		.filter((c) => c.cachePath && c.state !== 'adopted')
		.reverse()
	const { location, sceneIds, chapterId } = locate(item)
	const strip =
		sceneIds.length === 1
			? data.book.assets.filter(
					(other) =>
						other.assetId !== assetId &&
						other.cachePath &&
						data.targets
							.find((x) => x.targetId === other.assetId)
							?.uses.some(
								(use) =>
									use.chapterId === chapterId && use.sceneId === sceneIds[0],
							),
				)
			: []
	const used = uses(picture)
	const available = current?.actions ?? item.actions
	const unknown = current?.imageDeliveryUnknown
	const next = data.issues.find((x) => x.itemId !== itemId)
	const renewed =
		latest && latest.failedAttemptId !== failedAttemptId ? latest : undefined
	const gone = !current && !processing && !busy && !result
	const error = failed || (latest && latest.failedAttemptId !== failedAttemptId)
	useEffect(
		() =>
			onCreatorEvent(({ event: { type, payload } }) => {
				if (
					type !== 'workflow.assetChanged' ||
					payload.workId !== workId ||
					payload.itemId !== itemId ||
					payload.attemptId === failedAttemptId ||
					(attempt && payload.attemptId !== attempt)
				)
					return
				if (['failed', 'unknown', 'interrupted'].includes(payload.status)) {
					report(true)
					wait(false)
				}
				if (
					['adopted', 'candidate', 'placeholder', 'skipped'].includes(
						payload.status,
					)
				) {
					wait(false)
					refresh()
				}
			}),
		[workId, itemId, attempt, failedAttemptId, refresh],
	)
	function finish(value: Result) {
		complete(value)
		wait(false)
		refresh()
	}
	function start(action: Action) {
		if (!failedAttemptId || typeof target.revision !== 'number') return
		const binding: FailureBinding = {
			workId,
			itemId,
			failedAttemptId,
			assetId,
			expectedRevision: target.revision,
		}
		select(item)
		void run(async () => {
			const fresh = await call('crew.item', { workId, itemId })
			if (
				fresh.status !== 'open' ||
				fresh.failedAttemptId !== failedAttemptId ||
				fresh.groupId !== groupId ||
				fresh.target.revision !== binding.expectedRevision ||
				fresh.imageDeliveryUnknown?.requestKey !== unknown?.requestKey ||
				fresh.imageDeliveryUnknown?.executionId !== unknown?.executionId
			) {
				refresh()
				throw new Error(t('该图已更新，请重新选择'))
			}
			if (action === 'same' && unknown) {
				await call('crew.request.retry', { workId, ...unknown })
				back()
				return
			}
			if (action === 'change_visual') {
				if (!plan) {
					compare(
						await call('workflow.asset.proposeVisual', {
							...binding,
							instruction: text.trim(),
						}),
					)
					return
				}
				const ref = plan.item.decisionRef
				if (
					!ref ||
					ref.proposalId !== plan.proposalId ||
					plan.failedAttemptId !== failedAttemptId
				)
					throw new Error(t('方案已过期'))
				const { receipt } = await resolve(ref, {
					assetId,
					failedAttemptId,
					planRevision: plan.planRevision,
				})
				wait(!['executed', 'returned', 'rejected'].includes(receipt.status))
				compare(undefined)
			} else if (action === 'same' || action === 'rephrase') {
				const r = await call('workflow.asset.retry', {
					...binding,
					mode: action,
					instruction: action === 'rephrase' ? text.trim() : undefined,
				})
				track(r.attemptId)
				wait(['queued', 'painting', 'inspecting'].includes(r.status))
				report(['failed', 'unknown', 'interrupted'].includes(r.status))
			} else if (action === 'skip')
				finish(await call('workflow.asset.skip', binding))
			else if (action === 'usePlaceholder')
				finish(await call('workflow.asset.usePlaceholder', binding))
			change(undefined)
			refresh()
		})
	}
	const terminal = processing || result || gone || error
	const rows = processing && !latest ? [item, ...data.issues] : data.issues
	const failure = error ? latest : !terminal ? current : undefined
	const issue = failure?.imageDeliveryUnknown
		? humanizeError('image_delivery_unknown')
		: failure && placeholderIssue(failure)
	const message = error
		? (issue?.message ?? display(latest?.reason, t('出错')))
		: processing
			? t('处理中，保留上次画面')
			: result
				? result.missingRefs.length
					? t('仍缺 {{count}} 张，暂不可发布', {
							count: result.missingRefs.length,
						})
					: result.publications.some((p) => p.playable)
						? t('已处理，可继续游玩')
						: t('已处理，请检查发布状态')
				: gone
					? t('本次处理已结束')
					: (issue?.message ?? display(item.reason, t('画师未能交付这张图')))
	const buttons = [
		{
			action: 'same',
			icon: RotateCcw,
			title: unknown ? t('允许重画这张', { ns: 'queue' }) : t('原样重试'),
			detail: t('沿用原方案，只重画这张。'),
		},
		{
			action: 'rephrase',
			icon: MessageCircle,
			title: t('换说法重试'),
			detail: t('调整描述，不改变画面方案。'),
		},
		{
			action: 'change_visual',
			icon: Pencil,
			title: t('改画面再画'),
			detail: t('先比较新旧方案，同意后再画。'),
		},
		{
			action: 'usePlaceholder',
			icon: Image,
			title: t('先用占位发布'),
			detail: t('使用占位图继续检查，保留补图提醒。'),
		},
		{
			action: 'skip',
			icon: SkipForward,
			title: t('跳过这张'),
			detail: t('不写占位。缺少必需图片时不能发布。'),
		},
	] as const
	const side = buttons.find((b) => b.action === mode)
	const assetAspect =
		asset?.kind === 'character' || asset?.kind === 'expression'
			? 'cast'
			: 'scene'
	const usageSummary = used.join(' · ') || location
	const large = assetAspect === 'cast' ? 'portrait' : 'scene'
	const adopt =
		failedAttemptId && typeof target.revision === 'number'
			? async (c: Candidate) => {
					select(item)
					finish(
						await call('workflow.asset.adoptCandidate', {
							workId,
							itemId,
							failedAttemptId,
							assetId,
							expectedRevision: target.revision as number,
							groupId: c.groupId,
							candidateId: c.candidateId,
						}),
					)
					await refreshCandidates()
				}
			: undefined
	return (
		<WorkbenchPage
			title={plan ? t('改画面再画') : t('素材出错')}
			context={location || title}
			testId="asset-error"
			onBack={back}
			backLabel={t('返回制作台')}
		>
			<Pane
				width={240}
				padding="compact"
				className={a.indexPane}
				ariaLabel={t('出错图片')}
			>
				<div className={a.index}>
					<h2>
						{t('出错图片')} · {rows.length}
					</h2>
					{rows.map((x) => {
						const path = data.book.assets.find(
							(y) => y.assetId === x.target.id,
						)?.cachePath
						const { location } = locate(x)
						return (
							<Button
								variant="unstyled"
								className={s.choose}
								aria-pressed={x.failedAttemptId === failedAttemptId}
								key={x.itemId + x.failedAttemptId}
								onClick={() => select(x)}
							>
								<Tile variant="thumb" src={path && thumbnail(path)} />
								<span className={s.choiceMeta}>
									{location && (
										<strong className={a.issueLocation} title={location}>
											{location}
										</strong>
									)}
									<span className={s.muted}>{label(x.target.id)}</span>
									{processing && x.itemId === itemId && (
										<StatusWord tone="accent">{t('处理中')}</StatusWord>
									)}
								</span>
							</Button>
						)
					})}
				</div>
			</Pane>
			<Pane viewportTestId="error-content">
				<div className={a.frame}>
					<div className={s.head}>
						<h2>{label(assetId)}</h2>
						<Button
							icon={MessageCircle}
							variant="ghost"
							onClick={() =>
								open({
									workId,
									role: 'painter',
									sessionId: item.sessionId,
									item,
									focus: item.ownerRoute.focus,
								})
							}
						>
							{t('跟画师说')}
						</Button>
					</div>
					<Banner
						testId="resolution"
						kind={
							error || !terminal
								? 'error'
								: result?.missingRefs.length
									? 'warning'
									: 'info'
						}
					>
						{message}
					</Banner>
					{issue?.detail && <Details size="compact">{issue.detail}</Details>}
					{candidateError ? (
						<ErrorNotice
							error={{ message: humanizeError(candidateError).message }}
						/>
					) : candidatesLoading ? (
						<Spinner />
					) : !terminal && offers.length ? (
						<ul className={a.offers}>
							{offers.map((c, index) => (
								<li key={c.candidateId} className={a.offer}>
									<ZoomTile
										variant={large}
										fit="contain"
										src={c.cachePath && thumbnail(c.cachePath)}
										alt={labelCandidate(c)}
										testId="failed-image"
									/>
									<div className={a.offerText}>
										<strong>
											{labelCandidate(c)} · {candidateLabel(c)}
										</strong>
										{c.reason && <p className={s.muted}>{c.reason}</p>}
										<div className={a.offerActions}>
											<CandidateActions
												workId={workId}
												assetId={assetId}
												candidate={c}
												disabled={busy}
												primary={index === 0}
												afterWrite={async () => {
													await refreshCandidates()
													refresh()
												}}
												adopt={adopt}
												redraw={() =>
													navigate('/redraw', {
														state: { assetId, candidateId: c.candidateId },
													})
												}
											/>
										</div>
									</div>
								</li>
							))}
						</ul>
					) : asset?.cachePath ? (
						<ZoomTile
							variant={large}
							fit="contain"
							src={thumbnail(asset.cachePath)}
							alt={label(assetId)}
							testId="failed-image"
						/>
					) : (
						<span className={s.muted}>{t('没有可预览的画面')}</span>
					)}
					{plan && (
						<Card padding="compact" data-testid="visual-plan">
							<div className={a.planRows}>
								<div>
									<strong>{t('原画面')}</strong>
									<span>{display(plan.previousVisual, t('未提供原描述'))}</span>
								</div>
								<div>
									<strong>{t('新方案')}</strong>
									<span>
										{display(
											plan.proposedVisual,
											t('方案内容不可显示，暂不采用'),
										)}
									</span>
								</div>
							</div>
						</Card>
					)}
					{sceneIds.length === 1 && (
						<>
							<h3>{t('本场画面')}</h3>
							<div className={a.strip}>
								<ZoomTile
									variant="strip"
									stripAspect={assetAspect}
									alt={label(assetId)}
									invalid={!terminal || !!error}
									src={asset?.cachePath && thumbnail(asset.cachePath)}
									caption={
										asset?.status === 'placeholder'
											? t('占位图')
											: label(assetId)
									}
								/>
								{strip.map(({ assetId: id, kind, cachePath }) => (
									<ZoomTile
										variant="strip"
										stripAspect={
											kind === 'character' || kind === 'expression'
												? 'cast'
												: 'scene'
										}
										key={id}
										alt={label(id)}
										src={cachePath && thumbnail(cachePath)}
										caption={label(id)}
									/>
								))}
							</div>
						</>
					)}
					<span className={s.muted}>
						{used.join(' · ') ||
							(unknown
								? null
								: item.issueKind
									? issue?.hint
									: display(item.impact))}
					</span>
				</div>
			</Pane>
			<Pane
				width={260}
				className={a.actionsPane}
				viewportTestId="error-actions"
			>
				<div className={a.actions}>
					{terminal ? (
						<>
							<h2>
								{error ? t('出错') : processing ? t('处理中') : t('已处理')}
							</h2>
							<span className={s.muted}>{message}</span>
							<div className={s.list}>
								<h3>{t('使用位置')}</h3>
								<span className={s.muted}>{usageSummary}</span>
							</div>
							{renewed && error && (
								<Button variant="primary" onClick={() => select(renewed)}>
									{t('查看最新失败')}
								</Button>
							)}
							{next ? (
								<Button
									variant={renewed && error ? 'secondary' : 'primary'}
									onClick={() => select(next)}
								>
									{t('查看下一张')}
								</Button>
							) : (
								<Button
									variant={renewed && error ? 'secondary' : 'primary'}
									onClick={back}
								>
									{t('返回制作台')}
								</Button>
							)}
						</>
					) : side && mode ? (
						<>
							<h2>{side.title}</h2>
							<span className={s.muted}>{side.detail}</span>
							{usageSummary && (
								<div className={s.list}>
									<h3>{t('使用位置')}</h3>
									<span className={s.muted}>{usageSummary}</span>
								</div>
							)}
							{!plan && (
								<Textarea
									rows={4}
									value={text}
									onChange={edit}
									aria-label={t('修改意见')}
								/>
							)}
							<Button
								variant="primary"
								disabled={
									busy || (plan ? !display(plan.proposedVisual) : !text.trim())
								}
								icon={Check}
								onClick={() => start(mode)}
							>
								{plan
									? t('采用新方案')
									: mode === 'rephrase'
										? t('提交重试')
										: t('比较方案')}
							</Button>

							<Button
								icon={ChevronLeft}
								onClick={() => {
									change(undefined)
									compare(undefined)
									edit('')
								}}
							>
								{t('返回处理选项')}
							</Button>
						</>
					) : (
						<>
							<h2>{t('怎么处理')}</h2>
							<ul className={a.recovery}>
								{buttons
									.filter(({ action }) => available.includes(action))
									.map(({ action, title, detail, icon }) => (
										<li key={action}>
											<Button
												className={a.recoveryAction}
												disabled={busy}
												variant={
													action === 'same' && !offers.length
														? 'primary'
														: 'secondary'
												}
												icon={icon}
												onClick={() =>
													action === 'rephrase' || action === 'change_visual'
														? change(action)
														: start(action)
												}
											>
												{title}
											</Button>
											<span className={s.muted}>{detail}</span>
										</li>
									))}
							</ul>
						</>
					)}
				</div>
			</Pane>
		</WorkbenchPage>
	)
}
