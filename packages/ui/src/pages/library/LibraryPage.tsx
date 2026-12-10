import {
	type CommandOutput,
	commandError,
	installedProgressKey,
	productionQueueEvent,
} from '@novelive/creator/contract'
import {
	BookMarked,
	BookOpen,
	Check,
	CheckSquare,
	CircleAlert,
	CircleCheck,
	Clapperboard,
	Compass,
	Ellipsis,
	FolderSearch,
	LibraryBig,
	NotebookPen,
	PackageOpen,
	PackageX,
	Palette,
	Play,
	PlayCircle,
	Plus,
	Trash2,
	Upload,
} from 'lucide-react'
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import {
	Link,
	useNavigate,
	useOutletContext,
	useSearchParams,
} from 'react-router-dom'
import { Banner, Details, ErrorNotice, Skeleton } from '../../components'
import { Button } from '../../components/Button'
import { Chip, ProgressBar } from '../../components/Card'
import { Dropdown } from '../../components/Dropdown'
import { Checkbox, ConfirmDialog } from '../../components/Extended'
import { TextInput } from '../../components/Form'
import { EmptyState, Page, PageAction } from '../../components/Page'
import { Tabs, tabPanel } from '../../components/Tabs'
import { useToast } from '../../components/Toast'
import { WorkCover } from '../../components/WorkCover'
import { formatVolumeLabel } from '../../format/chapter'
import { humanizeError } from '../../format/errors'
import { formatPath, useHomeDir } from '../../format/path'
import { scoped } from '../../i18n'
import { productionRoutes, workRoute } from '../../routes/production'
import type { ShellOutletContext } from '../../shell/AppShell'
import type {
	LibraryStore,
	LibraryUnreadable,
	LibraryWork,
} from '../../shell/library-store'
import { formatActivePreparationStage } from '../production/preparationStageSummary'
import styles from './LibraryPage.module.css'
import { ImportPackage } from './share/ImportPackage'

const t = scoped('library')

type Tab = 'projects' | 'imported'
type Queue = CommandOutput<'production.getQueue'>
type UnreadableEntry = LibraryUnreadable[number]

interface Group {
	key: string
	title?: string
	works: LibraryWork[]
}

function matchesNeedle(needle: string, title: string, series?: string) {
	return (
		!needle ||
		title.toLowerCase().includes(needle) ||
		(series ?? '').toLowerCase().includes(needle)
	)
}

/** Series are grouped per project folder: different projects may reuse a series id. */
function groupWorks(works: LibraryWork[]) {
	const groups: Group[] = []
	const loose: LibraryWork[] = []
	for (const work of works) {
		const project = work.project
		if (!project) {
			loose.push(work)
			continue
		}
		let group = groups.find(({ key }) => key === project.directory)
		if (!group) {
			group = { key: project.directory, title: project.seriesTitle, works: [] }
			groups.push(group)
		}
		group.works.push(work)
	}
	for (const group of groups)
		group.works.sort(
			(a, b) => (a.project?.volumeIndex ?? 0) - (b.project?.volumeIndex ?? 0),
		)
	if (loose.length) groups.push({ key: '', works: loose })
	return groups
}

/**
 * 队列里一部作品的状态：等待视觉定稿、第一章确认点、暂停（需要处理）、
 * 准备（制作中的一种）、制作中、已停止或已完成。准备与停下的作品同样
 * 来自 `production.getQueue` 的 inactive 段，书库卡片与侧边栏、制作页
 * 共用同一组状态词（LIB-3 / PRD-6）。
 *
 * 等待视觉定稿（task 06 契约修订 fx-ui §2）：confirm_visual 相位已死——
 * 章节行在放行门成立的那一刻提交并当场恢复，永不停在 confirm-visual。
 * 信号由队列行持久事实投影（visualPending：准备跑过/有视觉候选，但画风
 * 或第一章主要角色未定稿）驱动，优先级高于其余 inactive 状态词——它是
 * 作品当前唯一可推进的动作。
 */
export type QueueState =
	| { kind: 'visual-pending' | 'confirm-first' }
	| { kind: 'attention' }
	| { kind: 'producing' }
	| {
			kind: 'preparing'
			activeStage?: {
				id: 'preview' | 'synthesis' | 'screening' | 'candidates'
				done: number
				total: number
			}
			stopped: boolean
	  }
	| { kind: 'stopped'; crashed: boolean }
	| { kind: 'done' }

export function queueState(
	queue: Queue | undefined,
	workId: string,
): QueueState | null {
	if (!queue) return null
	if (queue.active?.link.workId === workId) return { kind: 'producing' }
	if (queue.queued.some((work) => work.link.workId === workId))
		return { kind: 'producing' }
	for (const work of queue.inactive) {
		if (work.status === 'unavailable') continue
		if (work.link.workId !== workId) continue
		if (work.status === 'preparing' || work.status === 'paused') {
			if (work.visualPending) return { kind: 'visual-pending' }
		}
		if (work.status === 'awaiting_confirm') return { kind: 'confirm-first' }
		if (work.status === 'preparing')
			return {
				kind: 'preparing',
				activeStage: work.preparation.activeStage,
				stopped:
					work.preparation.status === 'stopped' ||
					work.preparation.status === 'failed' ||
					work.preparation.status === 'blocked',
			}
		if (work.status === 'paused')
			return work.reason === 'stopped' || work.reason === 'crashed'
				? { kind: 'stopped', crashed: work.reason === 'crashed' }
				: { kind: 'attention' }
		if (work.status === 'done') return { kind: 'done' }
	}
	return null
}

/**
 * queueState 的按队列缓存：同一队列对象里同一作品的状态行结构不变时
 * 保留旧引用——memo 的卡片行只在状态真正变化的那一张上重渲染。
 * 缓存随 queue 引用更换整体重建，键是 workId。
 */
const queueStateCache = new WeakMap<
	Queue,
	Map<string, { state: QueueState | null }>
>()
function queueStateMemoized(
	queue: Queue | undefined,
	workId: string,
): QueueState | null {
	const next = queueState(queue, workId)
	if (!queue) return next
	let perQueue = queueStateCache.get(queue)
	if (!perQueue) {
		perQueue = new Map()
		queueStateCache.set(queue, perQueue)
	}
	const cached = perQueue.get(workId)
	if (cached && sameQueueState(cached.state, next)) return cached.state
	perQueue.set(workId, { state: next })
	return next
}

/** QueueState 的结构相等：kind 相同且携带的字段逐个一致。 */
function sameQueueState(a: QueueState | null, b: QueueState | null): boolean {
	if (a === b) return true
	if (!a || !b || a.kind !== b.kind) return false
	if (a.kind === 'preparing' && b.kind === 'preparing') {
		if (a.stopped !== b.stopped) return false
		const [sa, sb] = [a.activeStage, b.activeStage]
		if (sa === sb) return true
		if (!sa || !sb) return false
		return sa.id === sb.id && sa.done === sb.done && sa.total === sb.total
	}
	if (a.kind === 'stopped' && b.kind === 'stopped')
		return a.crashed === b.crashed
	return true
}

interface ReadingProgress {
	read: number
	total: number
}

function statusLine({
	state,
	published,
	chapters,
	imported,
}: {
	state: QueueState | null
	published: number
	chapters: number
	imported?: boolean
}) {
	const counts = { published, chapters }
	if (imported)
		return published > 0
			? {
					text: t('共 {{chapters}} 章', { chapters }),
					icon: BookOpen,
					tone: 'quiet' as const,
				}
			: {
					text: t('暂无可游玩章节'),
					icon: PackageOpen,
					tone: 'quiet' as const,
				}
	if (state?.kind === 'visual-pending')
		return {
			text: t('视觉设定等你定稿'),
			icon: Palette,
			tone: 'attention' as const,
		}
	if (state?.kind === 'confirm-first')
		return {
			text: t('第一章等你过目'),
			icon: Play,
			tone: 'attention' as const,
		}
	if (state?.kind === 'attention')
		return {
			text: t('已发布 {{published}} / {{chapters}} 章 · 需要处理', counts),
			icon: CircleAlert,
			tone: 'attention' as const,
		}
	if (state?.kind === 'preparing')
		return state.stopped
			? {
					text: t('已停止 · 准备未完成'),
					icon: CircleAlert,
					tone: 'attention' as const,
				}
			: {
					text: state.activeStage
						? t('准备中 · {{detail}}', {
								detail: formatActivePreparationStage(state.activeStage),
							})
						: t('准备中'),
					icon: Clapperboard,
					tone: 'quiet' as const,
				}
	if (state?.kind === 'stopped')
		return {
			text: state.crashed
				? t('异常退出，点继续制作恢复')
				: chapters > 0 && published > 0
					? t('已发布 {{published}} / {{chapters}} 章 · 已停止', counts)
					: t('已停止'),
			icon: CircleAlert,
			tone: 'attention' as const,
		}
	if (state?.kind === 'done' || (chapters > 0 && published === chapters))
		return {
			text: t('全部 {{chapters}} 章已发布', { chapters }),
			icon: CircleCheck,
			tone: 'done' as const,
		}
	if (chapters === 0)
		return {
			text: t('尚未开始制作'),
			icon: BookOpen,
			tone: 'quiet' as const,
		}
	return {
		text: t('已发布 {{published}} / {{chapters}} 章', counts),
		icon: state?.kind === 'producing' ? Clapperboard : BookOpen,
		tone: 'quiet' as const,
	}
}

type WorkCardProps = {
	id: string
	title: string
	to?: string
	/** 卷标签（「第 2 卷 · 正文」）：卡内标题上方的安静首行。 */
	volume?: string
	published: number
	chapters: number
	state?: QueueState | null
	reading?: ReadingProgress
	mainVisual?: LibraryWork['mainVisual']
	badge?: ReactNode
	imported?: boolean
	/** 卡片右上角 ⋯ 菜单（移除／卸载）。 */
	actions?: ReactNode
	/** 书库批量多选态。 */
	selectable?: boolean
	selected?: boolean
	onToggleSelect?: () => void
}

/**
 * WorkCard 的比较器：标量逐字段、state/reading/badge/actions 看引用。
 * badge/actions 必须由父级缓存出稳定引用，这个契约钉在比较器旁边。
 */
function shallowWorkCardProps(
	a: Readonly<WorkCardProps>,
	b: Readonly<WorkCardProps>,
): boolean {
	return (
		a.id === b.id &&
		a.title === b.title &&
		a.volume === b.volume &&
		a.to === b.to &&
		a.published === b.published &&
		a.chapters === b.chapters &&
		a.state === b.state &&
		a.reading === b.reading &&
		a.mainVisual?.src === b.mainVisual?.src &&
		a.mainVisual?.version === b.mainVisual?.version &&
		a.badge === b.badge &&
		a.imported === b.imported &&
		a.actions === b.actions &&
		a.selectable === b.selectable &&
		a.selected === b.selected &&
		a.onToggleSelect === b.onToggleSelect
	)
}
/**
 * 书库作品卡：memo 生效的前提是父级把标量 props（id/title/计数/状态键）
 * 稳定下来——badge/actions 的 jsx 由父级按卡片参数缓存（见 useMemo），
 * 队列状态在父级压成不可变的状态键传入。这样书库重读、阅读进度或
 * 别张卡片的状态变化都不会连带整面卡片墙重渲染。
 */
const WorkCard = memo(function WorkCard({
	id,
	title,
	volume,
	to,
	published,
	chapters,
	state,
	reading,
	mainVisual,
	badge,
	imported,
	actions,
	selectable,
	selected,
	onToggleSelect,
}: WorkCardProps) {
	const line = statusLine({
		state: state ?? null,
		published,
		chapters,
		imported,
	})
	const Icon = line.icon
	const producing = state?.kind === 'producing' || state?.kind === 'preparing'
	const showProduction =
		!imported &&
		chapters > 0 &&
		(!reading || producing) &&
		!(state?.kind === 'preparing' && published === 0)
	const body = (
		<>
			<span
				className={`cover-tilt ${styles.cover}`}
				data-testid={imported ? 'imported-cover' : 'library-cover'}
			>
				<WorkCover
					seed={id}
					mainVisual={mainVisual}
					compact
					surface={imported ? 'imported' : 'library'}
					testId="library-cover-image"
				/>
			</span>
			<span className={styles.cardBody}>
				<span className={styles.cardHead}>
					<span className={styles.cardTitles}>
						{volume ? (
							<span className={styles.cardVolume}>{volume}</span>
						) : null}
						<strong
							className={`headline ${styles.title}`}
							id={`work-title-${id}`}
						>
							{title}
						</strong>
					</span>
				</span>
				<div className={styles.cardFoot}>
					<div className={styles.statusRow}>
						<span
							className={`${styles.status} ${
								line.tone === 'attention'
									? styles.statusAttention
									: line.tone === 'done'
										? styles.statusDone
										: styles.statusQuiet
							}`}
							id={`work-progress-${id}`}
						>
							<Icon aria-hidden="true" size={14} strokeWidth={1.8} />
							{line.text}
						</span>
						{badge ? <span className={styles.cardBadge}>{badge}</span> : null}
					</div>
					{/* 卡内只保留一条进度：制作中展示发布进度（0%/100% 时隐藏，
					    空条与满条都不携带信息），其余情况有阅读进度时展示阅读进度 */}
					{showProduction && published > 0 && published < chapters ? (
						<ProgressBar
							value={chapters ? published / chapters : 0}
							height={5}
							active={producing}
							label={t('已发布 {{published}} / {{chapters}} 章', {
								published,
								chapters,
							})}
						/>
					) : reading && !producing ? (
						<>
							<ProgressBar
								value={reading.read / reading.total}
								height={5}
								label={t('已读 {{read}} / {{total}} 章', {
									read: reading.read,
									total: reading.total,
								})}
							/>
							<span className={styles.readingCaption}>
								<span>
									{t('已读 {{read}} / {{total}} 章', {
										read: reading.read,
										total: reading.total,
									})}
								</span>
								<span className={styles.readingPercent}>
									{Math.round((reading.read / reading.total) * 100)}%
								</span>
							</span>
						</>
					) : null}
				</div>
			</span>
		</>
	)
	// 卡片主体是整卡链接；⋯ 菜单不是链接内容，绝对定位盖在卡片角落，
	// 与链接平级（嵌套交互元素既不可用也不合法）。
	const cardClass = `glass-panel nl-card-interactive ${styles.card}`
	if (selectable)
		return (
			<div className={styles.cardWrap}>
				<button
					type="button"
					className={`${styles.card} ${styles.cardSelectable} ${selected ? styles.cardSelected : ''}`}
					aria-pressed={Boolean(selected)}
					aria-labelledby={`work-title-${id}`}
					aria-describedby={`work-progress-${id}`}
					onClick={onToggleSelect}
				>
					{body}
				</button>
				<span
					aria-hidden="true"
					className={`${styles.selectBadge} ${selected ? styles.selectBadgeChecked : ''}`}
				>
					{selected && <Check size={12} strokeWidth={2.6} />}
				</span>
			</div>
		)
	if (!to)
		return (
			<div
				className={`glass-panel ${styles.card}`}
				data-disabled="true"
				title={imported ? t('这部作品还没有可游玩的章节') : undefined}
			>
				{body}
			</div>
		)
	return (
		<div className={styles.cardWrap}>
			<Link
				className={cardClass}
				to={to}
				aria-labelledby={`work-title-${id}`}
				aria-describedby={`work-progress-${id}`}
			>
				{body}
			</Link>
			{actions ? <span className={styles.cardMenu}>{actions}</span> : null}
		</div>
	)
}, shallowWorkCardProps)

/**
 * 工程作品卡的 memo 边界：badge/actions 的 jsx 与菜单闭包都收在这里，
 * 按 work/queue/reading 输入重算——输入引用没变（library-store 结构合并
 * + queueState 缓存）时整行不重渲染，卡片墙不随无关状态翻新。
 */
const ProjectWorkCard = memo(function ProjectWorkCard({
	work,
	state,
	reading,
	selectable,
	selected,
	onToggleSelect,
	onRequestRemoval,
	onRelocate,
}: {
	work: LibraryWork
	state: QueueState | null
	reading?: ReadingProgress
	selectable?: boolean
	selected?: boolean
	onToggleSelect?(workId: string): void
	onRequestRemoval(target: RemoveTarget): void
	onRelocate(entry: UnreadableEntry): void
}) {
	const navigate = useNavigate()
	const { workId, title, published, chapters, mainVisual, project } = work
	const handleToggle = useCallback(
		() => onToggleSelect?.(workId),
		[onToggleSelect, workId],
	)
	const volume = project
		? formatVolumeLabel({
				index: project.volumeIndex,
				title: project.volumeTitle,
			})
		: undefined
	return (
		<WorkCard
			id={workId}
			selectable={selectable}
			selected={selected}
			onToggleSelect={selectable ? handleToggle : undefined}
			title={title}
			volume={volume}
			to={
				state?.kind === 'visual-pending'
					? workRoute('visual', workId)
					: workRoute('work', workId)
			}
			published={published}
			chapters={chapters}
			state={state}
			reading={reading}
			mainVisual={mainVisual}
			badge={
				<>
					{work.reviewPending && <Chip active>{t('导入尚未核对')}</Chip>}
					{state?.kind === 'confirm-first' ? (
						<Chip active>{t('确认点 2')}</Chip>
					) : undefined}
				</>
			}
			actions={
				<CardMenu
					label={t('更多操作')}
					items={[
						...(work.reviewPending
							? [
									{
										label: t('回到导入核对'),
										icon: NotebookPen,
										onSelect: () =>
											navigate(
												`${productionRoutes.import}?resume=${encodeURIComponent(work.project?.directory ?? '')}`,
											),
									},
								]
							: []),
						{
							label: t('重新定位…'),
							icon: FolderSearch,
							onSelect: () =>
								onRelocate({
									workId,
									directory: work.project?.directory ?? null,
									reason: 'missing-directory',
									message: '',
								}),
						},
						{
							label: t('从书库移除…'),
							icon: Trash2,
							danger: true,
							onSelect: () => onRequestRemoval({ kind: 'work', workId, title }),
						},
					]}
				/>
			}
		/>
	)
})

/** 导入作品包的卡片行：卸载菜单闭包按包参数缓存，随同上书库卡片墙。 */
const PackageWorkCard = memo(function PackageWorkCard({
	workId,
	title,
	version,
	published,
	chapters,
	reading,
	mainVisual,
	selectable,
	selected,
	onToggleSelect,
	onRequestRemoval,
}: {
	workId: string
	title: string
	version: number
	published: number
	chapters: number
	reading?: ReadingProgress
	mainVisual?: LibraryWork['mainVisual']
	selectable?: boolean
	selected?: boolean
	onToggleSelect?(key: string): void
	onRequestRemoval(target: RemoveTarget): void
}) {
	const key = `${workId}/${version}`
	const handleToggle = useCallback(
		() => onToggleSelect?.(key),
		[onToggleSelect, key],
	)
	return (
		<WorkCard
			id={workId}
			title={title}
			to={published ? `/package/${workId}/${version}` : undefined}
			published={published}
			chapters={chapters}
			reading={reading}
			mainVisual={mainVisual}
			badge={<Chip>v{version}</Chip>}
			imported
			selectable={selectable}
			selected={selected}
			onToggleSelect={selectable ? handleToggle : undefined}
			actions={
				<CardMenu
					label={t('更多操作')}
					items={[
						{
							label: t('卸载…'),
							icon: PackageX,
							danger: true,
							onSelect: () =>
								onRequestRemoval({ kind: 'package', workId, version, title }),
						},
					]}
				/>
			}
		/>
	)
})

/** 卡片 ⋯ 菜单（移除／卸载）。 */
function CardMenu({
	label,
	items,
}: {
	label: string
	items: React.ComponentProps<typeof Dropdown>['items']
}) {
	return (
		<Dropdown
			label={label}
			className={styles.cardMenuButton}
			trigger={<Ellipsis aria-hidden="true" size={15} strokeWidth={1.8} />}
			items={items}
		/>
	)
}

type RemoveTarget =
	| { kind: 'work'; workId: string; title: string }
	| { kind: 'works-batch'; works: { workId: string; title: string }[] }
	| {
			kind: 'package'
			workId: string
			version: number
			title: string
	  }
	| {
			kind: 'packages-batch'
			packages: { workId: string; version: number; title: string }[]
	  }
	| { kind: 'unreadable'; entry: UnreadableEntry }

/**
 * 书库冷启动骨架：按作品卡的真实版面占位（88px 3:4 封面 + 标题 +
 * 状态行 + 进度条），书库到达时不发生布局跳动，替代 LoadingState
 * 的居中菊花。
 */
function LibraryCardSkeletons() {
	return (
		<ul className={styles.grid} role="status" aria-label={t('正在读取书库')}>
			{[0, 1, 2].map((card) => (
				<li key={card}>
					<div className={`glass-panel ${styles.card}`}>
						<Skeleton
							className={styles.cover}
							width={88}
							height={117}
							radius="var(--radius-md)"
						/>
						<span className={styles.cardBody}>
							<span className={styles.cardHead}>
								<span className={styles.cardTitles}>
									<Skeleton width={`${46 + ((card * 17) % 26)}%`} height={16} />
								</span>
							</span>
							<div className={styles.cardFoot}>
								<Skeleton width="58%" height={12} />
								<Skeleton height={5} radius="var(--radius-full)" />
							</div>
						</span>
					</div>
				</li>
			))}
		</ul>
	)
}

export function LibraryPage() {
	const { library, refreshLibrary } = useOutletContext<ShellOutletContext>()
	const [searchParams] = useSearchParams()
	const [tab, setTab] = useState<Tab>(
		searchParams.get('tab') === 'imported' ? 'imported' : 'projects',
	)
	const [query, setQuery] = useState('')
	const navigate = useNavigate()
	const home = useHomeDir()
	const toast = useToast()
	const share = window.novelive.host.share
	const installed = window.novelive.host.installed
	const progressApi = window.novelive.host.progress
	const [packages, setPackages] = useState<
		Awaited<ReturnType<NonNullable<typeof installed>['list']>>
	>([])
	const [queue, setQueue] = useState<Queue>()
	const [reading, setReading] = useState<Record<string, ReadingProgress>>({})
	const importInspect = useRef<(() => void) | null>(null)
	const [removal, setRemoval] = useState<RemoveTarget>()
	const [removeTrash, setRemoveTrash] = useState(false)
	const [removeBusy, setRemoveBusy] = useState(false)
	const [selectMode, setSelectMode] = useState(false)
	const [selectedWorkIds, setSelectedWorkIds] = useState<Set<string>>(
		() => new Set(),
	)
	const [selectedPackageKeys, setSelectedPackageKeys] = useState<Set<string>>(
		() => new Set(),
	)

	const exitSelectMode = useCallback(() => {
		setSelectMode(false)
		setSelectedWorkIds(new Set())
		setSelectedPackageKeys(new Set())
	}, [])

	useEffect(() => {
		if (!selectMode) return
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || removal !== undefined) return
			exitSelectMode()
		}
		window.addEventListener('keydown', onKeyDown)
		return () => window.removeEventListener('keydown', onKeyDown)
	}, [selectMode, removal, exitSelectMode])

	useEffect(() => {
		if (!installed) return
		let active = true
		const loadPackages = () => {
			void installed.list().then(
				(works) => {
					if (active) setPackages(works)
				},
				(cause: unknown) => {
					// 安装列表读不到时导入栏留空；错误沿浮空 promise 进 shell 的
					// unhandledrejection 边界，不在书库再画一条重复的错误横幅。
					console.error('novelive: unable to list installed packages', cause)
				},
			)
		}
		loadPackages()
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.event.type === 'library.changed') loadPackages()
		})
		return () => {
			active = false
			offEvent()
		}
	}, [installed])
	useEffect(() => {
		let active = true
		let revisionNow = 0
		const load = () => {
			const current = ++revisionNow
			void window.novelive.call('production.getQueue', {}).promise.then(
				(next) => {
					if (active && current === revisionNow) setQueue(next)
				},
				(error) => {
					// 取消与创作端断开是预期条件：断开时书库主体已显示错误横幅，
					// 队列状态随重连后的 creator.ready 重新读取；其余错误沿浮空 promise 传播，
					// 由 shell 的 unhandledrejection 边界转成创作者可见的提示。
					if (
						commandError.check(error) &&
						(error.code === 'cancelled' || error.code === 'creator_down')
					)
						return
					throw error
				},
			)
		}
		const offEvent = window.novelive.on('event', (envelope) => {
			if (
				envelope.scope !== 'app' ||
				!productionQueueEvent.check(envelope.event)
			)
				return
			revisionNow++
			setQueue(envelope.event.payload)
		})
		const offReady = window.novelive.on('creator.ready', load)
		const offDown = window.novelive.on('creator.down', () => {
			revisionNow++
			setQueue(undefined)
		})
		void window.novelive.host.appState().then((state) => {
			if (active && revisionNow === 0 && state.creator === 'ready') load()
		})
		return () => {
			active = false
			offEvent()
			offReady()
			offDown()
		}
	}, [])

	const store: LibraryStore = library
	const libraryReady = store.status === 'ready'
	const waitingFirstLoad =
		store.status === 'loading' && store.works.length === 0

	useEffect(() => {
		if (!progressApi || !libraryReady) return
		let active = true
		const keys: { key: string; total: number }[] = []
		for (const work of store.works)
			keys.push({ key: work.workId, total: work.published })
		for (const pack of packages)
			keys.push({
				key: installedProgressKey(pack.workId, pack.version),
				total: pack.published,
			})
		// 阅读进度读取失败不做本地兜底：徽章只是附加信息；
		// 错误沿浮空 promise 传播，由 shell 的 unhandledrejection 边界可见呈现。
		void Promise.all(
			keys.map(({ key, total }) =>
				progressApi.load(key).then((progress) => ({ key, total, progress })),
			),
		).then((results) => {
			if (!active) return
			const next: Record<string, ReadingProgress> = {}
			for (const { key, total, progress } of results) {
				if (!progress || !total) continue
				const chapters = new Set(
					progress.read.map((sentence) => sentence.chapterId),
				)
				if (progress.mainline) chapters.add(progress.mainline.chapterId)
				const read = Math.min(chapters.size, total)
				if (read > 0) next[key] = { read, total }
			}
			setReading(next)
		})
		return () => {
			active = false
		}
	}, [progressApi, libraryReady, store.works, packages])

	// 搜索过滤与系列/卷分组按输入 memo：书库重读经结构合并后未变的
	// works 数组保留引用，整棵分组树不重算，卡片墙也不随无关状态翻新。
	const needle = query.trim().toLowerCase()
	const visibleWorks = useMemo(() => {
		if (!needle) return store.works
		return store.works.filter((work) =>
			matchesNeedle(needle, work.title, work.project?.seriesTitle),
		)
	}, [needle, store.works])
	const visiblePackages = useMemo(() => {
		if (!needle) return packages
		return packages.filter((pack) => matchesNeedle(needle, pack.title))
	}, [needle, packages])
	const groups = useMemo(() => groupWorks(visibleWorks), [visibleWorks])

	const empty =
		libraryReady &&
		store.works.length === 0 &&
		store.unreadable.length === 0 &&
		packages.length === 0

	const relocateUnreadable = useCallback(
		async (entry: UnreadableEntry) => {
			const directory = await window.novelive.pickFolder()
			if (!directory) return
			try {
				await window.novelive.call('library.relocate', {
					workId: entry.workId,
					directory,
				}).promise
				toast(t('已重新定位，作品回到书库'))
				void refreshLibrary()
			} catch (failure) {
				const error = humanizeError(failure)
				toast(
					`${error.message}${error.hint ? ` ${error.hint}` : ''}`,
					CircleAlert,
				)
			}
		},
		[toast, refreshLibrary],
	)
	// 移除请求经 context 下发给卡片行菜单；setRemoval 的 dispatch 引用
	// 恒定，useCallback 只是补一层稳定签名。
	const requestRemoval = useCallback(
		(target: RemoveTarget) => setRemoval(target),
		[],
	)
	const relocateEntry = useCallback(
		(entry: UnreadableEntry) => void relocateUnreadable(entry),
		[relocateUnreadable],
	)
	const toggleSelectWork = useCallback((workId: string) => {
		setSelectedWorkIds((prev) => {
			const next = new Set(prev)
			if (next.has(workId)) next.delete(workId)
			else next.add(workId)
			return next
		})
	}, [])
	const toggleSelectPackage = useCallback((key: string) => {
		setSelectedPackageKeys((prev) => {
			const next = new Set(prev)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	}, [])
	const toggleSelectGroup = useCallback((workIds: string[]) => {
		setSelectedWorkIds((prev) => {
			const next = new Set(prev)
			const allSelected = workIds.every((id) => prev.has(id))
			for (const id of workIds) {
				if (allSelected) next.delete(id)
				else next.add(id)
			}
			return next
		})
	}, [])

	const activeVisibleCount =
		tab === 'projects' ? visibleWorks.length : visiblePackages.length
	const selectedVisibleCount =
		tab === 'projects'
			? visibleWorks.filter((w) => selectedWorkIds.has(w.workId)).length
			: visiblePackages.filter((p) =>
					selectedPackageKeys.has(`${p.workId}/${p.version}`),
				).length
	const allVisibleSelected =
		activeVisibleCount > 0 && selectedVisibleCount === activeVisibleCount
	const canMultiSelect =
		(tab === 'projects' && store.works.length > 0) ||
		(tab === 'imported' && packages.length > 0)

	const toggleSelectAllVisible = () => {
		if (tab === 'projects') {
			setSelectedWorkIds((prev) => {
				const next = new Set(prev)
				if (allVisibleSelected) {
					for (const w of visibleWorks) next.delete(w.workId)
				} else {
					for (const w of visibleWorks) next.add(w.workId)
				}
				return next
			})
		} else {
			setSelectedPackageKeys((prev) => {
				const next = new Set(prev)
				if (allVisibleSelected) {
					for (const p of visiblePackages)
						next.delete(`${p.workId}/${p.version}`)
				} else {
					for (const p of visiblePackages) next.add(`${p.workId}/${p.version}`)
				}
				return next
			})
		}
	}

	const requestBatchRemoval = () => {
		if (tab === 'projects') {
			const works = store.works
				.filter((w) => selectedWorkIds.has(w.workId))
				.map((w) => ({ workId: w.workId, title: w.title }))
			if (works.length) setRemoval({ kind: 'works-batch', works })
		} else {
			const items = packages
				.filter((p) => selectedPackageKeys.has(`${p.workId}/${p.version}`))
				.map((p) => ({
					workId: p.workId,
					version: p.version,
					title: p.title,
				}))
			if (items.length) setRemoval({ kind: 'packages-batch', packages: items })
		}
	}

	async function confirmRemoval() {
		if (!removal) return
		setRemoveBusy(true)
		try {
			if (removal.kind === 'package') {
				if (!installed) return
				const outcome = await installed.remove(removal.workId, removal.version)
				if (outcome.archived || 'keptForSeries' in outcome)
					toast(t('已卸载，存档与已读记录保留'))
				else
					toast(
						t(
							'已卸载，存档与已读记录保留；作品包文件仍在「文档/Novelive/导入的作品」里（这部设备没有可用的回收站）',
						),
						CircleAlert,
					)
				setPackages((current) =>
					current.filter(
						(pack) =>
							!(
								pack.workId === removal.workId &&
								pack.version === removal.version
							),
					),
				)
			} else if (removal.kind === 'packages-batch') {
				if (!installed) return
				const removedKeys = new Set<string>()
				let failed = 0
				for (const item of removal.packages) {
					try {
						await installed.remove(item.workId, item.version)
						removedKeys.add(`${item.workId}/${item.version}`)
					} catch {
						failed += 1
					}
				}
				setPackages((current) =>
					current.filter(
						(pack) => !removedKeys.has(`${pack.workId}/${pack.version}`),
					),
				)
				if (failed > 0) {
					toast(
						t('已卸载 {{ok}} 部作品，{{failed}} 部卸载失败', {
							ok: removedKeys.size,
							failed,
						}),
						CircleAlert,
					)
				} else {
					toast(
						t('已卸载 {{count}} 部作品，存档与已读记录保留', {
							count: removedKeys.size,
						}),
					)
				}
				exitSelectMode()
			} else if (removal.kind === 'works-batch') {
				let ok = 0
				let trashed = 0
				let trashFailed = 0
				let failed = 0
				for (const item of removal.works) {
					try {
						const result = await window.novelive.call('library.remove', {
							workId: item.workId,
							trash: removeTrash,
						}).promise
						ok += 1
						if (result.trashError) trashFailed += 1
						else if (result.trashed) trashed += 1
					} catch {
						failed += 1
					}
				}
				if (failed > 0) {
					toast(
						t('已移除 {{ok}} 部作品，{{failed}} 部移除失败', { ok, failed }),
						CircleAlert,
					)
				} else if (trashFailed > 0) {
					toast(
						t(
							'已从书库移除 {{ok}} 部作品；有 {{count}} 个工程文件夹没能移入回收站',
							{
								ok,
								count: trashFailed,
							},
						),
						CircleAlert,
					)
				} else if (trashed > 0) {
					toast(
						t('已从书库移除 {{count}} 部作品，工程文件夹已移入回收站', {
							count: ok,
						}),
					)
				} else {
					toast(
						t('已从书库移除 {{count}} 部作品，工程文件保留在原位置', {
							count: ok,
						}),
					)
				}
				void refreshLibrary()
				exitSelectMode()
			} else {
				const workId =
					removal.kind === 'unreadable' ? removal.entry.workId : removal.workId
				const result = await window.novelive.call('library.remove', {
					workId,
					trash: removal.kind === 'work' ? removeTrash : false,
				}).promise
				if (result.trashError)
					toast(
						t('已从书库移除；工程文件夹没能移入回收站，仍留在原位置'),
						CircleAlert,
					)
				else if (result.trashed)
					toast(t('已从书库移除，工程文件夹已移入回收站'))
				else toast(t('已从书库移除，工程文件保留在原位置'))
				void refreshLibrary()
			}
			setRemoval(undefined)
			setRemoveTrash(false)
		} catch (failure) {
			const error = humanizeError(failure)
			toast(
				`${error.message}${error.hint ? ` ${error.hint}` : ''}`,
				CircleAlert,
			)
		} finally {
			setRemoveBusy(false)
		}
	}

	const removalCopy = (() => {
		if (!removal) return { title: '', message: '' as ReactNode, confirm: '' }
		if (removal.kind === 'package')
			return {
				title: t('卸载《{{title}}》？', { title: removal.title }),
				message: t(
					'作品包会从这部设备上删除：安装内容移除，作品包文件移入回收站（这部设备没有回收站时留在原地，卸载结果会如实说明）。存档和已读记录都会保留，之后重新导入同一作品可以接着玩。',
				),
				confirm: t('卸载'),
			}
		if (removal.kind === 'packages-batch') {
			const sample = removal.packages
				.slice(0, 5)
				.map((item) => `《${item.title}》`)
				.join('、')
			const listText =
				removal.packages.length > 5
					? t('{{sample}} 等 {{count}} 部作品', {
							sample,
							count: removal.packages.length,
						})
					: sample
			return {
				title: t('批量卸载 {{count}} 部作品？', {
					count: removal.packages.length,
				}),
				message: t(
					'确定卸载 {{list}}？安装内容与作品包文件会移入回收站，存档和已读记录都会保留。',
					{ list: listText },
				),
				confirm: t('批量卸载'),
			}
		}
		if (removal.kind === 'works-batch') {
			const sample = removal.works
				.slice(0, 5)
				.map((item) => `《${item.title}》`)
				.join('、')
			const listText =
				removal.works.length > 5
					? t('{{sample}} 等 {{count}} 部作品', {
							sample,
							count: removal.works.length,
						})
					: sample
			return {
				title: t('从书库移除这 {{count}} 部作品？', {
					count: removal.works.length,
				}),
				message: t(
					'书库会忘掉 {{list}}，默认工程文件原样保留在磁盘上，之后可以重新导入或重新定位找回。',
					{ list: listText },
				),
				confirm: t('批量移除'),
			}
		}
		if (removal.kind === 'unreadable')
			return {
				title: t('从书库移除这部作品？'),
				message: t(
					'书库会忘掉这部作品。反正工程文件夹现在已经读不到，移除不影响磁盘上的任何文件；之后把文件夹放回去可以重新定位找回。',
				),
				confirm: t('移除'),
			}
		return {
			title: t('从书库移除《{{title}}》？', { title: removal.title }),
			message: t(
				'书库会忘掉这部作品，默认工程文件原样保留在磁盘上，之后可以重新导入或重新定位找回。',
			),
			confirm: t('移除'),
		}
	})()
	return (
		<Page
			title={t('书库')}
			width="workbench"
			actions={
				<div className={styles.actions}>
					{share && (
						<ImportPackage
							api={share}
							pickPackage={async () =>
								(await window.novelive.pickFiles('package'))[0]
							}
							pickProjectFolder={() => window.novelive.pickFolder()}
							onImported={(kind) => {
								void refreshLibrary()
								// SHR-2：导入为工程的副本落在 我的工程，包导入落在
								// 导入的作品——弹窗关上后创作者必须正好看着新东西
								// 出现的那个标签页。
								setTab(kind === 'asProject' ? 'projects' : 'imported')
								if (installed)
									void installed.list().then((works) => setPackages(works))
							}}
							inspectRef={importInspect}
							hideTrigger={empty}
						/>
					)}
					{!empty && (
						<PageAction icon={Plus} to={productionRoutes.import}>
							{t('新建工程')}
						</PageAction>
					)}
				</div>
			}
		>
			{store.status === 'error' && store.works.length === 0 ? (
				<ErrorNotice
					error={{
						message: t('无法读取书库，请重试'),
						detail: store.error ?? undefined,
					}}
					onRetry={() => void refreshLibrary()}
				/>
			) : waitingFirstLoad ? (
				<LibraryCardSkeletons />
			) : empty ? (
				<EmptyState
					card
					icon={LibraryBig}
					title={t('书库还是空的')}
					text={t('新建工程开始改编小说，或导入 .novelive 作品包直接游玩')}
					actions={
						<>
							<PageAction icon={Plus} to={productionRoutes.import}>
								{t('新建工程')}
							</PageAction>
							{share && (
								<Button icon={Upload} onClick={() => importInspect.current?.()}>
									{t('导入作品包')}
								</Button>
							)}
							<Button
								variant="ghost"
								icon={Compass}
								onClick={() => navigate('/welcome')}
							>
								{t('查看使用引导')}
							</Button>
						</>
					}
				/>
			) : (
				<>
					<div className={styles.tabs}>
						<Tabs<Tab>
							id="library"
							label={t('书库')}
							active={tab}
							onChange={(nextTab) => {
								setTab(nextTab)
								exitSelectMode()
							}}
							tabs={[
								{ key: 'projects', label: t('我的工程'), icon: NotebookPen },
								{ key: 'imported', label: t('导入的作品'), icon: PlayCircle },
							]}
						/>
						<div className={styles.tabsTools}>
							{(store.works.length > 1 || packages.length > 1) && (
								<TextInput
									type="search"
									className={styles.search}
									value={query}
									onChange={setQuery}
									placeholder={t('搜索作品或系列')}
									aria-label={t('搜索作品或系列')}
								/>
							)}
							{canMultiSelect && (
								<Button
									size="sm"
									variant={selectMode ? 'primary' : 'secondary'}
									icon={CheckSquare}
									onClick={() => {
										if (selectMode) exitSelectMode()
										else setSelectMode(true)
									}}
								>
									{selectMode ? t('退出多选') : t('多选')}
								</Button>
							)}
						</div>
					</div>
					{selectMode && canMultiSelect && (
						<div className={styles.batchBar}>
							<Checkbox
								checked={allVisibleSelected}
								label={
									selectedVisibleCount > 0
										? t('已选 {{count}} / {{total}} 部', {
												count: selectedVisibleCount,
												total: activeVisibleCount,
											})
										: t('全选当前列表')
								}
								onChange={toggleSelectAllVisible}
							/>
							<div className={styles.batchActions}>
								<Button
									size="sm"
									variant="danger"
									icon={tab === 'projects' ? Trash2 : PackageX}
									disabled={
										tab === 'projects'
											? selectedWorkIds.size === 0
											: selectedPackageKeys.size === 0
									}
									onClick={requestBatchRemoval}
								>
									{tab === 'projects'
										? t('批量移除 ({{count}})', {
												count: selectedWorkIds.size,
											})
										: t('批量卸载 ({{count}})', {
												count: selectedPackageKeys.size,
											})}
								</Button>
								<Button size="sm" variant="ghost" onClick={exitSelectMode}>
									{t('完成')}
								</Button>
							</div>
						</div>
					)}
					{tab === 'projects' ? (
						<section
							{...tabPanel('library', 'projects')}
							className={styles.projects}
						>
							{store.unreadable.length > 0 && (
								<div className={styles.alert}>
									<Banner
										kind="warning"
										action={
											<Button
												variant="ghost"
												size="sm"
												onClick={() => void refreshLibrary()}
											>
												{t('重新读取')}
											</Button>
										}
									>
										<span role="alert">
											{t('有 {{count}} 部作品无法读取', {
												count: store.unreadable.length,
											})}
										</span>
									</Banner>
									<ul className={styles.unreadableList}>
										{store.unreadable.map((entry) => (
											<li
												key={entry.workId}
												className={`hover-row ${styles.unreadableRow}`}
											>
												<span className={styles.unreadableInfo}>
													<strong className={styles.unreadableTitle}>
														{entry.title ?? entry.workId}
													</strong>
													<span className={styles.unreadableMeta}>
														{unreadableReasonText(entry.reason)}
														{entry.directory
															? ` · ${formatPath(entry.directory, home)}`
															: ''}
													</span>
												</span>
												<span
													className={`row-actions ${styles.unreadableActions}`}
												>
													<Button
														variant="ghost"
														size="sm"
														icon={FolderSearch}
														onClick={() => void relocateUnreadable(entry)}
													>
														{t('重新定位…')}
													</Button>
													<Button
														variant="ghost"
														size="sm"
														icon={Trash2}
														onClick={() =>
															setRemoval({ kind: 'unreadable', entry })
														}
													>
														{t('移除')}
													</Button>
												</span>
											</li>
										))}
									</ul>
									<Details>
										<p className={styles.alertDetail}>
											{t(
												'这些作品的工程文件夹可能已被移动、重命名或删除，也可能文件已损坏。把文件夹放回原位置后重新读取即可找回，也可以用「重新定位」直接指到新的位置。',
											)}
										</p>
									</Details>
								</div>
							)}
							{!libraryReady ? (
								<LibraryCardSkeletons />
							) : visibleWorks.length === 0 && store.works.length === 0 ? (
								<EmptyState icon={NotebookPen} text={t('还没有作品')} card />
							) : visibleWorks.length === 0 ? (
								<EmptyState
									icon={NotebookPen}
									text={t('没有符合搜索的作品')}
									card
									actions={
										<Button
											variant="ghost"
											size="sm"
											onClick={() => setQuery('')}
										>
											{t('清除搜索')}
										</Button>
									}
								/>
							) : (
								groups.map((group) => (
									<div key={group.key} className={styles.group}>
										{group.title && (
											<h2 className={styles.groupTitle}>
												<BookMarked
													aria-hidden="true"
													size={16}
													strokeWidth={1.8}
												/>
												{group.title}
												{selectMode && group.works.length > 1 ? (
													<Button
														size="sm"
														variant="ghost"
														className={styles.groupSelectBtn}
														onClick={() =>
															toggleSelectGroup(
																group.works.map((w) => w.workId),
															)
														}
													>
														{group.works.every((w) =>
															selectedWorkIds.has(w.workId),
														)
															? t('取消本系列')
															: t('全选本系列')}
													</Button>
												) : (
													<Dropdown
														label={t('更多')}
														className={styles.groupMenu}
														trigger={
															<Ellipsis
																aria-hidden="true"
																size={15}
																strokeWidth={1.8}
															/>
														}
														items={[
															{
																label: t('在文件夹中显示'),
																icon: FolderSearch,
																disabled: !window.novelive.host.revealPath,
																onSelect: () =>
																	void window.novelive.host.revealPath?.({
																		root: group.key,
																		path: '.',
																	}),
															},
														]}
													/>
												)}
											</h2>
										)}
										<ul className={styles.grid}>
											{group.works.map((work) => (
												<li key={work.workId}>
													<ProjectWorkCard
														work={work}
														state={queueStateMemoized(queue, work.workId)}
														reading={reading[work.workId]}
														selectable={selectMode}
														selected={selectedWorkIds.has(work.workId)}
														onToggleSelect={toggleSelectWork}
														onRequestRemoval={requestRemoval}
														onRelocate={relocateEntry}
													/>
												</li>
											))}
										</ul>
									</div>
								))
							)}
						</section>
					) : (
						<section
							{...tabPanel('library', 'imported')}
							className={styles.projects}
						>
							{visiblePackages.length === 0 && packages.length === 0 ? (
								<EmptyState
									icon={PlayCircle}
									text={t('还没有导入的作品')}
									card
									actions={
										share ? (
											<Button
												icon={Upload}
												onClick={() => importInspect.current?.()}
											>
												{t('导入作品包')}
											</Button>
										) : undefined
									}
								/>
							) : visiblePackages.length === 0 ? (
								<EmptyState
									icon={PlayCircle}
									text={t('没有符合搜索的作品')}
									card
									actions={
										<Button
											variant="ghost"
											size="sm"
											onClick={() => setQuery('')}
										>
											{t('清除搜索')}
										</Button>
									}
								/>
							) : (
								<ul className={styles.grid}>
									{visiblePackages.map(
										({
											workId,
											title,
											version,
											published,
											chapters,
											mainVisual,
										}) => (
											<li key={`${workId}/${version}`}>
												<PackageWorkCard
													workId={workId}
													title={title}
													version={version}
													published={published}
													chapters={chapters}
													reading={
														reading[installedProgressKey(workId, version)]
													}
													mainVisual={mainVisual}
													selectable={selectMode}
													selected={selectedPackageKeys.has(
														`${workId}/${version}`,
													)}
													onToggleSelect={toggleSelectPackage}
													onRequestRemoval={requestRemoval}
												/>
											</li>
										),
									)}
								</ul>
							)}
						</section>
					)}
				</>
			)}
			<ConfirmDialog
				open={removal !== undefined}
				title={removalCopy.title}
				message={
					removal?.kind === 'work' || removal?.kind === 'works-batch' ? (
						<div className={styles.removalMessage}>
							<span>{removalCopy.message}</span>
							<div className={styles.trashChoice}>
								<Checkbox
									checked={removeTrash}
									disabled={removeBusy}
									label={
										removal.kind === 'works-batch'
											? t('同时把所选工程文件夹移入回收站')
											: t('同时把工程文件夹移入回收站')
									}
									onChange={setRemoveTrash}
								/>
							</div>
						</div>
					) : (
						removalCopy.message
					)
				}
				confirmLabel={removalCopy.confirm}
				cancelLabel={t('取消')}
				danger
				busy={removeBusy}
				onConfirm={() => void confirmRemoval()}
				onCancel={() => {
					if (!removeBusy) {
						setRemoval(undefined)
						setRemoveTrash(false)
					}
				}}
			/>
		</Page>
	)
}

/** 书库逐条列出的 unreadable reason 的本地化文案（静态 key，提取器可见）。 */
function unreadableReasonText(reason: UnreadableEntry['reason']) {
	switch (reason) {
		case 'missing-directory':
			return t('工程文件夹不存在（可能被移动、重命名或删除）')
		case 'not-a-project':
			return t('文件夹内容不是有效的工程')
		case 'work-not-found':
			return t('工程中找不到这部作品（可能已并入其他卷）')
		case 'unreadable':
			return t('工程文件损坏或无法读取')
	}
}
