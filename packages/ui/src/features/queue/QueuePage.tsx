import type {
	CrewOverviewDto,
	CrewQueueSnapshotDto,
} from '@novelive/creator/contract'
import { ChevronRight, CircleStop, ListOrdered, Moon, Play } from 'lucide-react'
import {
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { actionLabel } from '../../format/action'
import { display } from '../../format/display'
import { type HumanizedError, humanizeError } from '../../format/errors'
import { workCovers } from '../../hooks/coverImage'
import { useCachedQuery } from '../../hooks/useCachedQuery'
import {
	Button,
	Card,
	CREW_ROLE_META,
	EmptyState,
	ErrorNotice,
	IconButton,
	ProgressMeter,
	RoleAvatar,
	Skeleton,
	SortableDragHandle,
	SortableList,
	StandardPage,
	StatusWord,
	WorkCover,
} from '../../kit'
import type { LibrarySelection as CurrentWork } from '../library'
import { queueCommand } from './api'
import { QueueChapters } from './QueueChapters'
import styles from './QueuePage.module.css'
import { useQueueSnapshot } from './QueueProvider'

export const queueRoute = {
	path: '/queue',
	parent: '/',
	Component: QueuePage,
} as const
type Row = CrewQueueSnapshotDto['entries'][number]
type QueueTarget = {
	workId: string | null
	requestKey: string | null
	button: RefObject<HTMLButtonElement | null>
	work: RefObject<HTMLDivElement | null>
}

function QueueRow({
	row,
	target,
	active,
	canMoveNext,
	handle,
	open,
	run,
	busy,
	cover,
}: {
	row: Row
	cover?: string
	target: QueueTarget
	active?: boolean
	canMoveNext?: boolean
	handle?: ReactNode
	open: (work: CurrentWork) => void
	run: (command: () => Promise<unknown>) => void
	busy: boolean
}) {
	const { t } = useTranslation('queue')
	const [info, setInfo] = useState<CrewOverviewDto>()
	const [chapters, showChapters] = useState(false)
	const [approved, setApproved] = useState<string>()
	const [error, setError] = useState<HumanizedError>()
	const { workId, state, reason } = row
	useEffect(() => {
		let current = true
		queueCommand('crew.overview', { workId: row.workId }).then(
			(value) => {
				if (current) {
					setInfo(value)
					setError(undefined)
				}
			},
			(cause) => {
				if (current) setError(humanizeError(cause))
			},
		)
		return () => {
			current = false
		}
	}, [row])
	const members = info?.roles.filter(
		({ status, detail }) => status === 'running' && detail,
	)
	// 整部作品能继续时，断开的回复跟着「继续制作」接上，不单列。
	const unknown = row.resumeRefs.flatMap((ref) =>
		ref.resultUnknown &&
		ref.requestKey &&
		!(ref.requestKind === 'text' && row.canResume)
			? [{ ...ref, requestKey: ref.requestKey }]
			: [],
	)
	const selected = target.workId === workId
	const staleTarget =
		selected &&
		target.requestKey !== null &&
		target.requestKey !== approved &&
		!row.resumeRefs.some((ref) => ref.requestKey === target.requestKey)
	const reviewKey = unknown.find(
		({ requestKey }) =>
			target.requestKey === null || target.requestKey === requestKey,
	)?.requestKey
	const locateWork =
		selected && !reviewKey ? { ref: target.work, tabIndex: -1 } : undefined
	const label = {
		queued: t('排队中'),
		running: t('制作中'),
		paused: t('已停止'),
		waiting_confirm: t('待确认'),
		needs_attention: t('需要处理'),
		done: t('已完成'),
	}
	const title = row.title ?? info?.title ?? t('未命名作品')
	const stopped = state === 'paused' || row.manualStop
	const failed = state === 'needs_attention' || state === 'waiting_confirm'
	const status = stopped ? t('已停止') : label[state]
	const reasonText = row.issueKind
		? humanizeError(row.issueKind).message
		: reason && t(display(reason))
	const rawDetail = unknown.length
		? null
		: [
				reasonText !== status && reasonText,
				!reason && row.resumeRequired && t('制作中断，请继续制作。'),
				!reason &&
					row.resumeRefs.some((ref) => ref.reason === 'preempted') &&
					t('已让出制作槽，等待继续'),
			]
				.filter(Boolean)
				.join(' · ')
	const go = () => {
		if (info)
			open({
				workId,
				title,
				imported: false,
				published: info.totals.published,
				chapters: info.totals.total,
			})
	}
	const prioritize = (preemptActive: boolean) =>
		run(() => queueCommand('crew.prioritize', { workId, preemptActive }))
	const stop = (
		<Button
			icon={CircleStop}
			disabled={busy}
			onClick={() => run(() => queueCommand('crew.stop', { workId }))}
		>
			{t('立即停止')}
		</Button>
	)
	const priorities = info && info.totals.total > 0 && state !== 'done' && (
		<IconButton
			size="sm"
			variant={chapters ? 'secondary' : 'ghost'}
			icon={ListOrdered}
			label={t('章节优先')}
			aria-expanded={chapters}
			onClick={() => showChapters(!chapters)}
		/>
	)
	const details = (
		<>
			{staleTarget && (
				<ErrorNotice error={{ message: t('这条请求已不再待处理。') }} />
			)}
			{unknown.map((ref) => {
				const { executionId, requestKey, requestKind } = ref
				const text = requestKind === 'text'
				return (
					<div
						key={requestKey}
						className={styles.request}
						data-testid="queue-unknown"
					>
						<span className={styles.warn}>
							{[
								display(ref.requestLabel),
								text
									? t('回复中断')
									: humanizeError('image_delivery_unknown').message,
								display(ref.requestDetail),
								ref.manualImage
									? t('允许后，请回原会话重新发起绘制。')
									: !text && stopped && t('允许后，继续制作才会重画。'),
							]
								.filter(Boolean)
								.join(' · ')}
						</span>
						<Button
							ref={
								selected && reviewKey === requestKey ? target.button : undefined
							}
							disabled={busy}
							onClick={() =>
								run(async () => {
									await queueCommand('crew.request.retry', {
										workId,
										executionId,
										requestKey,
									})
									if (target.requestKey === requestKey) setApproved(requestKey)
								})
							}
						>
							{text
								? t('继续这条回复')
								: ref.manualImage || stopped
									? t('允许重画这张')
									: t('重新生成这张')}
						</Button>
					</div>
				)
			})}
			{chapters && info && (
				<QueueChapters
					row={row}
					volumeId={info.volumeId}
					busy={busy}
					run={run}
				/>
			)}
		</>
	)
	if (active) {
		return (
			<Card className={styles.active} padding="none" data-testid="queue-work">
				<div className={styles.activeCover}>
					<WorkCover
						seed={workId}
						title={title}
						coverUrl={cover}
						compact
						size="fill"
					/>
				</div>
				<div className={styles.activeBody} {...locateWork}>
					<div className={styles.activeHead}>
						<Button
							variant="unstyled"
							className={styles.name}
							disabled={!info}
							onClick={go}
						>
							{title}
						</Button>
						<StatusWord>{status}</StatusWord>
					</div>
					{members?.map((member) => (
						<div
							key={member.role}
							className={styles.line}
							data-testid="queue-action"
						>
							<RoleAvatar role={member.role} size="sm" />
							<span>
								{CREW_ROLE_META[member.role].label} ·{' '}
								{actionLabel(member.detail)}
							</span>
						</div>
					))}
					{rawDetail && (
						<span className={styles.dim} data-testid="queue-reason">
							{rawDetail}
						</span>
					)}
					{info && (
						<div className={styles.progress}>
							<ProgressMeter
								size="md"
								value={info.totals.published}
								max={info.totals.total}
								ariaLabel={t('已发布')}
							/>
							<span className="tabular-nums">
								{t('已发布 {{published}} / {{total}} 章', info.totals)}
							</span>
						</div>
					)}
					{error && <ErrorNotice error={{ message: error.message }} />}
				</div>
				<div className={styles.activeAction}>
					{priorities}
					{stop}
				</div>
				{details}
			</Card>
		)
	}
	return (
		<Card className={styles.entry} padding="none" data-testid="queue-work">
			<div className={styles.entryLead} {...locateWork}>
				{handle}
				<WorkCover seed={workId} title={title} coverUrl={cover} size="sm" />
				<div className={styles.identity}>
					<Button
						variant="unstyled"
						className={styles.name}
						disabled={!info}
						onClick={go}
					>
						{title}
					</Button>
					{rawDetail && (
						<span
							className={failed ? styles.warn : styles.dim}
							data-testid="queue-reason"
						>
							{rawDetail}
						</span>
					)}
				</div>
			</div>
			<div className={styles.progress}>
				{info && (
					<>
						<ProgressMeter
							size="sm"
							value={info.totals.published}
							max={info.totals.total}
							ariaLabel={t('已发布')}
						/>
						<span className="tabular-nums">
							{t('{{published}} / {{total}} 章', info.totals)}
						</span>
					</>
				)}
			</div>
			<StatusWord
				tone={failed && !stopped ? 'danger' : 'neutral'}
				className={styles.status}
			>
				{status}
			</StatusWord>
			<div className={styles.tools}>
				{priorities}
				{state === 'queued' && (
					<IconButton
						size="sm"
						icon={CircleStop}
						label={t('立即停止')}
						disabled={busy}
						onClick={() => run(() => queueCommand('crew.stop', { workId }))}
					/>
				)}
				{row.canResume ? (
					<Button
						icon={Play}
						disabled={busy}
						onClick={() =>
							run(async () => {
								const result = await queueCommand('crew.resume', { workId })
								if (!result.resumed)
									throw {
										code: 'invalid_config',
										message: display(
											result.queue.entries.find(
												(entry) => entry.workId === workId,
											)?.reason,
											t('未能继续制作，请检查此步骤的待办或当前状态。', {
												ns: 'sessions',
											}),
										),
									}
							})
						}
					>
						{t('继续制作')}
					</Button>
				) : state === 'queued' && row.eligible ? (
					<>
						{canMoveNext && (
							<Button
								variant="ghost"
								disabled={busy}
								onClick={() => prioritize(false)}
							>
								{t('排到下一位')}
							</Button>
						)}
						<Button
							title={t('中止当前制作，保留成果，原作品回到队列')}
							disabled={busy}
							onClick={() => prioritize(true)}
						>
							{t('立即切换')}
						</Button>
					</>
				) : (
					<Button icon={ChevronRight} disabled={!info} onClick={go}>
						{failed ? t('去处理') : t('制作台')}
					</Button>
				)}
			</div>
			{error && (
				<div className={styles.chapters}>
					<ErrorNotice error={{ message: error.message }} />
				</div>
			)}
			{details}
		</Card>
	)
}

function QueuePage({
	back,
	go,
	onSelectWork,
}: {
	back: () => void
	go: (to: string) => void
	onSelectWork: (work: CurrentWork) => void
}) {
	const { t } = useTranslation('queue')
	const snapshot = useQueueSnapshot()
	const queue = snapshot?.queue
	const [error, setError] = useState<HumanizedError>()
	const [busy, setBusy] = useState(false)
	const location = useLocation()
	const params = new URLSearchParams(location.search)
	const button = useRef<HTMLButtonElement>(null)
	const work = useRef<HTMLDivElement>(null)
	const focused = useRef<typeof location | null>(null)
	// 深链只定位。等真实队列到达再聚焦一次，刷新与取消都不能重新触发操作。
	useEffect(() => {
		if (!queue || busy || focused.current === location) return
		const target = button.current ?? work.current
		if (!target) return
		focused.current = location
		target.scrollIntoView({ block: 'center' })
		target.focus({ preventScroll: true })
	}, [busy, location, queue])
	async function run(command: () => Promise<unknown>) {
		setBusy(true)
		setError(undefined)
		try {
			await command()
		} catch (cause) {
			setError(humanizeError(cause))
		} finally {
			setBusy(false)
		}
	}
	const active = queue?.entries.find(
		(row) => row.state === 'running' && row.workId === queue.activeWorkId,
	)
	const rest = queue?.entries.filter((row) => row !== active) ?? []
	const waiting = rest.filter(
		(row) => row.state === 'queued' && !row.manualStop,
	)
	const groups = [
		{
			title: t('待确认'),
			rows: rest.filter(
				(row) => !row.manualStop && row.state === 'waiting_confirm',
			),
		},
		{
			title: t('需要处理'),
			rows: rest.filter(
				(row) => !row.manualStop && row.state === 'needs_attention',
			),
		},
		{
			title: t('已停止'),
			rows: rest.filter((row) => row.manualStop || row.state === 'paused'),
		},
		{
			title: t('已完成'),
			rows: rest.filter((row) => !row.manualStop && row.state === 'done'),
		},
	]
	const covers = useCachedQuery('work:covers', workCovers)
	const common = {
		target: {
			workId: params.get('workId'),
			requestKey: params.get('requestKey'),
			button,
			work,
		},
		busy,
		run,
		open: (work: CurrentWork) => {
			onSelectWork(work)
			go('/studio')
		},
	}
	const missingRequest = Boolean(
		queue &&
			common.target.requestKey &&
			!queue.entries.some((row) => row.workId === common.target.workId),
	)

	return (
		<StandardPage
			title={t('制作队列')}
			parentLabel={t('书库')}
			onBack={back}
			testId="production-queue-page"
			scrollTestId="queue-content-scroll"
		>
			{missingRequest && (
				<ErrorNotice error={{ message: t('这条请求已不再待处理。') }} />
			)}
			{snapshot?.error ? (
				<ErrorNotice error={{ message: snapshot.error.message }} />
			) : !queue ? (
				<Skeleton />
			) : !queue.entries.length ? (
				<>
					{error && <ErrorNotice error={{ message: error.message }} />}
					<EmptyState
						placement="page"
						icon={Moon}
						title={queue.slotState === 'idle' ? t('制作组空闲') : undefined}
						text={t('没有排队的作品')}
					/>
				</>
			) : (
				<div className={styles.sections}>
					{error && <ErrorNotice error={{ message: error.message }} />}
					{active ? (
						<section aria-label={t('当前占用制作槽的作品')}>
							<QueueRow
								row={active}
								key={active.workId}
								active
								cover={covers.data?.get(active.workId)}
								{...common}
							/>
						</section>
					) : queue.slotState === 'idle' ? (
						<Card className={styles.idle} padding="none">
							<Moon size={16} aria-hidden="true" />
							<strong>{t('制作组空闲')}</strong>
						</Card>
					) : null}
					{waiting.length > 0 && (
						<section>
							<div className={styles.sectionHead}>
								<h2>
									{t('等待制作')} · {waiting.length}
								</h2>
								<StatusWord>{t('拖动调整顺序')}</StatusWord>
							</div>
							<SortableList
								items={waiting}
								getId={(row) => row.workId}
								disabled={busy}
								testId="waiting-works"
								ariaLabel={t('拖动调整顺序')}
								onReorder={(rows, _, to) => {
									const row = rows[to]
									void run(() =>
										queueCommand('crew.queue.reorder', {
											workId: row.workId,
											expectedRevision: row.revision,
											afterWorkId: rows[to - 1]?.workId ?? null,
										}),
									)
								}}
								renderItem={(row, { index, handleProps }) => (
									<QueueRow
										row={row}
										cover={covers.data?.get(row.workId)}
										canMoveNext={Boolean(active) || index > 0}
										{...common}
										handle={
											<>
												<SortableDragHandle
													{...handleProps}
													label={t('拖动调整顺序')}
												/>
												<span className={`${styles.dim} tabular-nums`}>
													{String(index + 1).padStart(2, '0')}
												</span>
											</>
										}
									/>
								)}
							/>
						</section>
					)}
					{groups.map(
						({ title, rows }) =>
							rows.length > 0 && (
								<section key={title}>
									<h2>
										{title} · {rows.length}
									</h2>
									{rows.map((row) => (
										<QueueRow
											key={row.workId}
											row={row}
											cover={covers.data?.get(row.workId)}
											{...common}
										/>
									))}
								</section>
							),
					)}
				</div>
			)}
		</StandardPage>
	)
}
