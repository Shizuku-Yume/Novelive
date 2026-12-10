import type {
	CommandInput,
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
} from '@novelive/creator/contract'
import {
	BarChart3,
	BookOpen,
	BookOpenText,
	Check,
	ChevronsUpDown,
	Clapperboard,
	Contrast,
	LibraryBig,
	type LucideIcon,
	Moon,
	NotebookPen,
	Palette,
	PlayCircle,
	Plus,
	Settings,
	Sparkles,
	Sun,
} from 'lucide-react'
import {
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
	type NavigateFunction,
	type NavigateOptions,
	NavLink,
	Outlet,
	type To,
	useLocation,
	useMatch,
	useNavigate,
} from 'react-router-dom'
import { Button } from '../components/Button'
import { Dropdown } from '../components/Dropdown'
import { Banner, Tooltip } from '../components/Extended'
import { ErrorNotice } from '../components/Feedback'
import { usePresence } from '../components/Motion'
import { ScrollArea } from '../components/ScrollArea'
import { SlidingIndicator } from '../components/SlidingIndicator'
import { WorkCover } from '../components/WorkCover'
import { formatVolumeLabel } from '../format/chapter'
import type { HumanizedError } from '../format/errors'
import { formatWorkTitle, workTitlesFromList } from '../format/work'
import { msg, scoped } from '../i18n'
import { findAssignedModel } from '../pages/settings/models/presets'
import { AgentPanel } from '../panels/agent/AgentPanel'
import { productionRoutes, workRoute } from '../routes/production'
import styles from './AppShell.module.css'
import { type ThemeMode, useAppearance } from './appearance'
import markLight from './brand/novelive-mark.svg'
import markDark from './brand/novelive-mark-dark.svg'
import { CreatorSlowNotice } from './CreatorSlowNotice'
import { GlobalProductionQueue } from './GlobalProductionQueue'
import { type LibraryStore, useLibraryStore } from './library-store'
import {
	runNavigationWithViewTransition,
	shouldHandleNavClick,
} from './route-transition'
import {
	buildShellOutletContext,
	createSnapshotPublishedStore,
	publishedCountFromSnapshot,
	useSnapshotPublishedCount,
} from './snapshot-store'
import { useShellNavigation } from './useShellNavigation'
import { useUnhandledRejectionNotice } from './useUnhandledRejectionNotice'
import {
	packageMemoryStale,
	parsePackageMemoryRef,
	projectMemoryStale,
	resolvePackageMemory,
	type WorkNavRoute,
	workNavDisabledReason,
} from './work-nav'

const t = scoped('shell')

const navigation = [
	{ to: '/', icon: LibraryBig, name: msg('书库'), testId: undefined },
	{ to: '/styles', icon: Palette, name: msg('画风库'), testId: 'nav-styles' },
	{ to: '/usage', icon: BarChart3, name: msg('用量'), testId: undefined },
	{ to: '/settings', icon: Settings, name: msg('设置'), testId: undefined },
]

/**
 * 快照已发布计数的外部存储（NAV-1）：模块级单例而非 AppShell state——
 * production.snapshot 事件在制作中每秒多次到达，放进 React state 会让
 * 整个 `<Outlet>` 子树跟着重渲染；订阅经 useSyncExternalStore 精确到
 * 真正读取计数的侧边栏导航子树（snapshot-store.ts）。
 */
const snapshotPublishedStore = createSnapshotPublishedStore()
const themes: { value: ThemeMode; icon: LucideIcon; name: string }[] = [
	{ value: 'light', icon: Sun, name: msg('亮色') },
	{ value: 'dark', icon: Moon, name: msg('暗色') },
	{ value: 'system', icon: Contrast, name: msg('跟随系统') },
]
const workNavigation: {
	route: WorkNavRoute
	icon: LucideIcon
	name: string
}[] = [
	{ route: 'work', icon: BookOpen, name: msg('概览') },
	{ route: 'play', icon: PlayCircle, name: msg('游玩') },
	{ route: 'production', icon: Clapperboard, name: msg('制作') },
	{ route: 'editor', icon: NotebookPen, name: msg('编辑') },
	{ route: 'bible', icon: BookOpenText, name: msg('设定集') },
]

const recentWorkKey = 'novelive.recentWork'

type InstalledWork = Awaited<
	ReturnType<NonNullable<typeof window.novelive.host.installed>['list']>
>[number]

function readRecentWork() {
	// 键不存在时 getItem 返回 null（数据而非错误）；
	// 访问本身抛错不在预期之内，不做防御。
	return localStorage.getItem(recentWorkKey) ?? undefined
}

/** 记忆最近打开的作品；写入抛错不在预期之内，不做防御。 */
function writeRecentWork(ref: string) {
	localStorage.setItem(recentWorkKey, ref)
}

/** 平台快捷键提示：macOS 用 ⌘，其余用 Ctrl（navigator.platform 在新浏览器上
   可能为空，故同时看 userAgent）。 */
function isMacPlatform(): boolean {
	if (typeof navigator === 'undefined') return false
	const platform = navigator.platform ?? ''
	const ua = navigator.userAgent ?? ''
	return /mac/i.test(platform) || /mac os x/i.test(ua)
}

function NavItem({
	to,
	end,
	icon: Icon,
	disabledReason,
	activeWhen,
	testId,
	children,
}: {
	to: string
	end?: boolean
	icon: LucideIcon
	/** 给原因即禁用：不渲染链接，tooltip 说清为什么点不了（NAV-1）。 */
	disabledReason?: string
	/** 额外的激活路径（/work/:id/runs 深链也点亮「制作」）。 */
	activeWhen?: string
	testId?: string
	children: ReactNode
}) {
	// 钩子必须无条件先于一切提前返回：禁用态下不渲染链接，代价是一次无命中匹配。
	const extraActive = useMatch(activeWhen ?? '/never-match-0000')
	const vtNavigate = useViewTransitionNavigate()
	const { pathname, search } = useLocation()
	if (disabledReason)
		return (
			<Tooltip text={disabledReason}>
				<span className={styles.navDisabled} aria-disabled="true">
					<span
						className={`nl-nav-item ${styles.navBody}`}
						data-active="false"
						data-disabled="true"
					>
						<Icon aria-hidden="true" size={18} strokeWidth={1.8} />
						<span>{children}</span>
					</span>
				</span>
			</Tooltip>
		)
	return (
		<NavLink
			to={to}
			end={end}
			className={styles.navLink}
			data-testid={testId}
			onClick={(event) => {
				// 声明式 <HashRouter> 下 react-router 的 viewTransition 选项不接线
				// （仅数据路由器支持），点击统一改走壳内的 VT 包裹导航；
				// replace 语义与 RR 一致：已在目标路径上不向历史栈压重复条目。
				if (!shouldHandleNavClick(event)) return
				event.preventDefault()
				vtNavigate(to, { replace: `${pathname}${search}` === to })
			}}
		>
			{({ isActive }) => (
				<span
					className={`nl-nav-item ${styles.navBody}`}
					data-active={isActive || extraActive ? 'true' : 'false'}
				>
					<Icon aria-hidden="true" size={18} strokeWidth={1.8} />
					<span>{children}</span>
				</span>
			)}
		</NavLink>
	)
}

/**
 * 壳内统一导航钩子：useNavigate 的 View Transitions 包裹版本。
 * 声明式 <HashRouter> 下 RR 自带 viewTransition 无效（见 route-transition.ts），
 * 所有壳内导航——NavLink 点击、编程式 navigate——都经此包裹。
 */
function useViewTransitionNavigate(): NavigateFunction {
	const routerNavigate = useNavigate()
	return useCallback<NavigateFunction>(
		((to: To | number, options?: NavigateOptions) => {
			runNavigationWithViewTransition(() => {
				if (typeof to === 'number') routerNavigate(to)
				else routerNavigate(to, options)
			})
		}) as NavigateFunction,
		[routerNavigate],
	)
}

/**
 * 作品导航列表：独立组件，只有它订阅 snapshotPublishedStore——
 * 高频快照事件的重渲染被隔离在这一小棵子树内，AppShell 本体、
 * 侧边栏其余部分与 `<Outlet>` 页面子树都不参与（D6 渲染级联治理）。
 */
function WorkNavItems({
	workId,
	work,
	worksLoaded,
}: {
	workId: string
	work: LibraryStore['works'][number] | undefined
	worksLoaded: boolean
}) {
	const snapshotCount = useSnapshotPublishedCount(
		snapshotPublishedStore,
		workId,
	)
	return (
		<>
			{workNavigation.map(({ route, icon, name }) => (
				<NavItem
					key={route}
					end
					to={workRoute(route, workId)}
					icon={icon}
					activeWhen={route === 'production' ? '/work/:id/runs' : undefined}
					disabledReason={workNavDisabledReason(
						route,
						work,
						worksLoaded,
						t,
						snapshotCount,
					)}
				>
					{t(name)}
				</NavItem>
			))}
		</>
	)
}
export interface SettingsHost {
	config: CommandOutput<'config.get'> | undefined
	updateConfig(patch: ConfigUpdate): Promise<MaskedConfig>
	resetConfig(): Promise<void>
	migrateLegacyProviders(): Promise<MaskedConfig>
}

export interface ShellOutletContext extends SettingsHost {
	agentOpen: boolean
	openAgent(sessionId?: string): void
	closeAgent(): void
	setAgentPosition(position: CommandInput<'chat.send'>['position']): void
	/** 共享书库（CON-1）：全应用唯一一份 library.list 数据，事件驱动保持实时。 */
	library: LibraryStore
	/** 兼容别名：改动书库后让共享 store 立即重读。 */
	refreshLibrary(): void
}
export function AppShell() {
	const [config, setConfig] = useState<SettingsHost['config']>()
	const [ready, setReady] = useState(false)
	const [interruption, setInterruption] = useState<
		'down' | 'failed' | 'breaker'
	>()
	const [hostError, setHostError] = useState('')
	// 最后一道错误边界：浮空 promise 漏出的未处理 rejection → 可见 ErrorNotice，
	// humanize 后的文案与原始原因都展示；下一条 rejection 顶替上一条。
	const [unhandledError, setUnhandledError] = useState<HumanizedError>()
	const notifyUnhandled = useCallback(
		(error: HumanizedError) => setUnhandledError(error),
		[],
	)
	useUnhandledRejectionNotice(notifyUnhandled)
	useShellNavigation()
	const { pathname } = useLocation()
	const routeWorkId = useMatch('/work/:id/*')?.params.id
	// 壳内编程式导航统一过 View Transitions 包裹：支持且未要求减弱动效时
	// 包进视图过渡，否则直接同步导航；快速连续导航由浏览器跳过旧过渡。
	const navigate = useViewTransitionNavigate()
	const library = useLibraryStore()
	const works = library.works
	// 只有成功加载过书库（ready）才算「知道作品还在不在」：首次拉取失败
	// 是瞬时故障（works 为空但不能据此判断作品没了），NAV-3 的清理与
	// 导航禁用都必须等 ready，绝不拿 error 态的空数组当事实。
	const worksLoaded = library.status === 'ready'
	// 快照事件只写入外部存储（模块级单例），不进 React state：高频
	// production.snapshot 不再触发 AppShell 与 <Outlet> 子树重渲染，
	// 真正读取计数的是侧边栏导航的订阅子树（见渲染处的 WorkNavItems）。
	useEffect(() => {
		return window.novelive.on('event', (envelope) => {
			if (envelope.event.type !== 'production.snapshot') return
			const { workId, count } = publishedCountFromSnapshot(
				envelope.event.payload,
			)
			snapshotPublishedStore.observe(workId, count)
		})
	}, [])
	const [recentWorkId, setRecentWorkId] = useState(readRecentWork)
	const installed = window.novelive.host.installed
	const [packages, setPackages] = useState<InstalledWork[]>([])
	const [packagesLoaded, setPackagesLoaded] = useState(false)
	const packageRef =
		routeWorkId || !recentWorkId
			? undefined
			: parsePackageMemoryRef(recentWorkId)
	// 记忆里的版本号解析到已安装版本：同 workId 的包以新版本替换安装后，
	// 旧版本号的记忆指向当前安装的版本（docs/ux.md 版本更新），只有
	// workId 整个不在已安装列表里（卸载）才算 stale，由下面的清理效果抹掉。
	const resolvedPackage = packageRef
		? resolvePackageMemory(packageRef, packages)
		: undefined
	const recentPackage = resolvedPackage?.installed
	const routePackage = routeWorkId
		? packages.find((item) => String(item.workId) === String(routeWorkId))
		: undefined
	const workId = routeWorkId ?? (packageRef ? undefined : recentWorkId)
	const work = works.find((item) => item.workId === workId)
	// NAV-3：书库已加载（ready）但最近打开的作品已不在书库里（移除、
	// 卷合并被丢弃），清掉 stale 记忆，侧边栏不再为不存在的作品渲染导航。
	// 判断本身（ready 门控、精确匹配）是 work-nav.ts 里的领域逻辑。
	const workIsPackageRef = Boolean(packageRef)
	useEffect(() => {
		if (
			recentWorkId &&
			!workIsPackageRef &&
			projectMemoryStale(recentWorkId, works, worksLoaded)
		) {
			localStorage.removeItem(recentWorkKey)
			setRecentWorkId(undefined)
		}
	}, [worksLoaded, recentWorkId, workIsPackageRef, works])
	// 作品包记忆同样要清理：包卸载后（workId 整个不在已安装列表里）
	// ref 再也解析不到作品。包列表成功加载过才判断，
	// 加载失败/未到不当作证据（与 ready 门控同一原则）。
	useEffect(() => {
		// 在效果内部重新解析：packageRef 是每次渲染现算的对象
		// （身份每轮都变），原始字符串 recentWorkId 才是稳定的触发键。
		if (!recentWorkId) return
		const ref = parsePackageMemoryRef(recentWorkId)
		if (ref && packageMemoryStale(ref, packages, packagesLoaded)) {
			localStorage.removeItem(recentWorkKey)
			setRecentWorkId(undefined)
		}
	}, [recentWorkId, packages, packagesLoaded])
	// 替换安装后记忆里的旧版本号重写为已安装版本：解析一次到位，
	// 之后深链、切换菜单与卸载（installed-remove 按版本定位）都直接命中，
	// 不再每轮渲染现算。
	useEffect(() => {
		if (!recentWorkId) return
		const ref = parsePackageMemoryRef(recentWorkId)
		if (!ref) return
		// 与上面 stale 清理同一门控：包列表还没成功加载过时，空数组只是
		// 「不知道」，绝不能据此判定「版本不精确」而把记忆改写丢作品。
		if (!packagesLoaded) return
		const resolved = resolvePackageMemory(ref, packages)
		if (resolved && !resolved.exact) {
			const next = `package:${ref.workId}:${resolved.installed.version}`
			writeRecentWork(next)
			setRecentWorkId(next)
		}
	}, [recentWorkId, packages, packagesLoaded])
	// 侧边栏与切换菜单的作品名统一经过格式化：查不到绝不回退到 UUID
	const workTitles = workTitlesFromList(works)
	const showWork = Boolean(routeWorkId || work)
	const isImportedPackage =
		Boolean(recentPackage) || Boolean(routePackage && !work)
	const isProject = Boolean(workId && showWork && !isImportedPackage)
	const [agentOpen, setAgentOpen] = useState(false)
	const [agentFull, setAgentFull] = useState(false)
	// 待切到的会话：运行记录页「打开对话」等深链入口请求一次，
	// 面板消费后清空（不是常驻状态——同一会话重复打开也要能再触发）。
	const [agentSessionRequest, setAgentSessionRequest] = useState<string>()

	const [agentPosition, setAgentPosition] =
		useState<CommandInput<'chat.send'>['position']>()
	const [pendingTheme, setPendingTheme] = useState<ThemeMode>()
	const themeWriteRef = useRef<{ running: boolean; next?: ThemeMode }>({
		running: false,
	})
	const { theme, setTheme } = useAppearance(config)
	const { i18n } = useTranslation()
	const updateConfig = useCallback(async (patch: ConfigUpdate) => {
		const saved = await window.novelive.call('config.update', patch).promise
		setConfig(saved)
		return saved
	}, [])
	const persistTheme = useCallback(
		(value: ThemeMode) => {
			const queue = themeWriteRef.current
			if (queue.running) {
				queue.next = value
				return
			}
			queue.running = true
			void (async () => {
				let current: ThemeMode | undefined = value
				try {
					while (current) {
						const target = current
						current = undefined
						try {
							await updateConfig({ theme: target })
							setHostError((prev) => (prev === t('无法保存主题') ? '' : prev))
						} catch (error) {
							const code =
								error && typeof error === 'object' && 'code' in error
									? error.code
									: undefined
							if (code === 'creator_down' || code === 'cancelled') {
								setPendingTheme(queue.next ?? target)
								queue.next = undefined
								return
							}
							console.error('novelive: unable to save theme', error)
							setHostError(t('无法保存主题'))
						}
						if (queue.next) {
							current = queue.next
							queue.next = undefined
						}
					}
				} finally {
					queue.running = false
				}
			})()
		},
		[updateConfig],
	)
	const resetConfig = useCallback(async () => {
		setConfig(await window.novelive.call('config.reset', {}).promise)
	}, [])
	const migrateLegacyProviders = useCallback(async () => {
		const saved = await window.novelive.call(
			'config.migrateLegacyProviders',
			{},
		).promise
		setConfig(saved)
		return saved
	}, [])
	useEffect(() => {
		let active = true
		let revision = 0
		const loadConfig = () => {
			const current = ++revision
			void window.novelive.call('config.get', {}).promise.then(
				(saved) => {
					if (active && current === revision) setConfig(saved)
				},
				(error) => {
					console.error('novelive: unable to load config', error)
					if (active && current === revision)
						setHostError(t('无法读取设置，请重新启动创作端。'))
				},
			)
		}
		const onReady = () => {
			setReady(true)
			setInterruption(undefined)
			setHostError('')
			loadConfig()
		}
		const unsubscribeReady = window.novelive.on('creator.ready', onReady)
		const unsubscribeConfig = window.novelive.on('event', (envelope) => {
			if (envelope.event.type === 'config.changed') loadConfig()
		})
		const unsubscribeDown = window.novelive.on('creator.down', () => {
			const current = ++revision
			setReady(false)
			setInterruption('down')
			void window.novelive.host.appState().then(
				(state) => {
					if (active && current === revision && state.creator === 'failed')
						setInterruption(state.breakerOpen ? 'breaker' : 'failed')
				},
				(error) => {
					setHostError(t('无法读取创作端状态，请重新启动应用。'))
					console.error('novelive: unable to read host state', error)
				},
			)
		})
		void window.novelive.host.appState().then(
			(state) => {
				if (!active || revision !== 0) return
				if (state.creator === 'ready') onReady()
				else if (state.creator === 'failed')
					setInterruption(state.breakerOpen ? 'breaker' : 'failed')
			},
			(error) => {
				// 主进程同步快照的 IPC 读取失败：无法判断创作端状态，
				// 按断开处理并记录，界面已显示「创作端未就绪」。
				console.error('novelive: unable to read host state', error)
				if (active) setInterruption('down')
			},
		)
		return () => {
			active = false
			unsubscribeReady()
			unsubscribeConfig()
			unsubscribeDown()
		}
	}, [])

	async function runHostAction(action: 'openLogDir' | 'restartCreator') {
		setHostError('')
		try {
			await window.novelive.host[action]()
		} catch (error) {
			console.error(`novelive: host action ${action} failed`, error)
			setHostError(
				action === 'openLogDir'
					? t('无法打开诊断信息')
					: t('无法重新启动创作端'),
			)
		}
	}

	useEffect(() => {
		if (!routeWorkId) return
		setRecentWorkId(routeWorkId)
		writeRecentWork(routeWorkId)
	}, [routeWorkId])
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh after navigation
	useEffect(() => {
		if (!installed) return
		let active = true
		void installed.list().then(
			(list) => {
				if (!active) return
				setPackages(list)
				// 只有成功读到的列表才算「包还在不在」的事实来源，
				// 卸载后 stale 记忆的清理门控在它上面（同 ready 原则）。
				setPackagesLoaded(true)
			},
			(error) => {
				if (!active) return
				console.error('novelive: unable to list installed packages', error)
				setHostError(t('无法读取已导入的作品。'))
			},
		)
		return () => {
			active = false
		}
	}, [installed, pathname])
	useEffect(() => {
		if (!installed) return
		let active = true
		const offEvent = window.novelive.on('event', (envelope) => {
			if (envelope.event.type !== 'library.changed') return
			void installed.list().then(
				(list) => {
					if (!active) return
					setPackages(list)
					setPackagesLoaded(true)
				},
				(error) => {
					if (!active) return
					console.error('novelive: unable to list installed packages', error)
					setHostError(t('无法读取已导入的作品。'))
				},
			)
		})
		return () => {
			active = false
			offEvent()
		}
	}, [installed])
	// biome-ignore lint/correctness/useExhaustiveDependencies: 换作品时清空 Agent 的位置；同作品内的页面切换保留
	useEffect(() => {
		setAgentPosition(undefined)
	}, [workId])
	const showAgent = isProject
	const agentVisible = agentOpen && showAgent
	// 退场时长对齐 --dur-exit（140ms）：overlay 的 drawer-out 动画同值，
	// 超时卸载发生在动画完成之后，不会截尾。
	const agentPresence = usePresence(agentVisible, 140)
	const lastAgentWorkId = useRef<string | undefined>(undefined)
	if (workId && showAgent) lastAgentWorkId.current = workId
	// 作品消失（例如回到书库）时退出动画仍需要有效的 workId
	const panelWorkId = showAgent ? workId : lastAgentWorkId.current
	const mainScrollRef = useRef<HTMLDivElement>(null)
	// 所有页面共用一个滚动容器，换页时回到顶部
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset scroll on navigation only
	useEffect(() => {
		mainScrollRef.current?.scrollTo({ top: 0 })
	}, [pathname])
	const closeAgent = useCallback(() => {
		setAgentOpen(false)
		setAgentFull(false)
	}, [])
	const openAgent = useCallback(
		(sessionId?: string) => {
			if (!showAgent) return
			if (sessionId) setAgentSessionRequest(sessionId)
			setAgentOpen(true)
		},
		[showAgent],
	)
	// 全局拖放守卫（IMP-5）：浏览器/Electron 默认把窗口内松开的文件当导航
	// 处理——整个会话被替换掉，向导状态全丢。除了显式声明拖放目标的组件
	// （它们自己已经 preventDefault），窗口任何位置的 dragover/drop 都拦下。
	useEffect(() => {
		const prevent = (event: DragEvent) => {
			event.preventDefault()
		}
		window.addEventListener('dragover', prevent)
		window.addEventListener('drop', prevent)
		return () => {
			window.removeEventListener('dragover', prevent)
			window.removeEventListener('drop', prevent)
		}
	}, [])
	// 主题点击立即生效；创作端就绪或配置可用后补写持久化
	useEffect(() => {
		if (!pendingTheme || !ready || !config || 'configError' in config) return
		const value = pendingTheme
		setPendingTheme(undefined)
		persistTheme(value)
	}, [pendingTheme, ready, config, persistTheme])

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (
				(event.ctrlKey || event.metaKey) &&
				!event.altKey &&
				!event.shiftKey &&
				event.key.toLowerCase() === 'j'
			) {
				if (!showAgent) return
				event.preventDefault()
				setAgentOpen((open) => !open)
				return
			}
			if (event.key === 'Escape') {
				if (
					event.defaultPrevented ||
					document.querySelector('[role="dialog"], dialog[open]')
				)
					return
				if (agentFull) setAgentFull(false)
				else if (agentVisible) closeAgent()
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [showAgent, agentFull, agentVisible, closeAgent])

	// useLibraryStore 每轮渲染返回新对象字面量；上下文的稳定性取决于
	// 真实数据原语（works/unreadable/status/error 是 state 值，refresh 是
	// 稳定 useCallback），按原语重组后身份只在数据变化时更新。
	// library-store 内部的原子化重构属于任务 04，这里只做壳侧稳定化。
	const stableLibrary: LibraryStore = useMemo(
		() => ({
			status: library.status,
			works: library.works,
			unreadable: library.unreadable,
			error: library.error,
			refresh: library.refresh,
		}),
		[
			library.status,
			library.works,
			library.unreadable,
			library.error,
			library.refresh,
		],
	)
	const refreshLibrary = useCallback(
		() => void stableLibrary.refresh(),
		[stableLibrary],
	)
	// 上下文身份只随真实输入变化：构建器是纯净透传（snapshot-store.ts，
	// 可单测），useMemo 保证无关 shell 状态（快照流已被隔离在存储外，
	// 未处理通知、主题切换等）不再重建上下文、级联重渲染消费页面。
	const outletContext: ShellOutletContext = useMemo(
		() =>
			buildShellOutletContext({
				config,
				updateConfig,
				resetConfig,
				migrateLegacyProviders,
				agentOpen: agentVisible,
				openAgent,
				closeAgent,
				setAgentPosition,
				library: stableLibrary,
				refreshLibrary,
			}),
		[
			config,
			updateConfig,
			resetConfig,
			migrateLegacyProviders,
			agentVisible,
			openAgent,
			closeAgent,
			refreshLibrary,
			stableLibrary,
		],
	)

	const rememberRecent = (ref: string) => {
		setRecentWorkId(ref)
		writeRecentWork(ref)
	}
	// 切换菜单按「工程 / 作品包」分组：分组标题是禁用的菜单项，
	// 靠 menuitem 样式内的 disabled 态渲染成分组标签（不干预 Dropdown 组件）。
	const projectItems = works.map((item) => ({
		label: workTitles.get(item.workId) ?? item.title,
		icon: item.workId === workId ? Check : NotebookPen,
		onSelect: () => navigate(workRoute('work', item.workId)),
	}))
	const packageItems = packages.map((item) => {
		const ref = `package:${item.workId}:${item.version}`
		return {
			label: t('{{title}} · v{{version}}', {
				title: item.title,
				version: item.version,
			}),
			icon: recentPackage === item ? Check : PlayCircle,
			onSelect: () => {
				rememberRecent(ref)
				if (item.published > 0)
					navigate(`/package/${item.workId}/${item.version}`)
				else if (routeWorkId) navigate('/?tab=imported')
			},
		}
	})
	const switchItems = [
		...(projectItems.length
			? [
					{
						label: t('工程'),
						disabled: true,
						onSelect: () => {},
					},
					...projectItems,
				]
			: []),
		...(packageItems.length
			? [
					{
						label: t('作品包'),
						disabled: true,
						onSelect: () => {},
					},
					...packageItems,
				]
			: []),
	]
	const switcher = switchItems.length > 1 && (
		<Dropdown
			label={t('换一部作品')}
			className={`nl-icon-btn ${styles.switcher}`}
			trigger={
				<ChevronsUpDown aria-hidden="true" size={16} strokeWidth={1.8} />
			}
			items={switchItems}
		/>
	)
	const packageSection = isImportedPackage
		? routePackage && !work
			? routePackage
			: recentPackage
		: undefined
	// 三段导航各自的容器：共享滑动指示器（SlidingIndicator）渲染在容器内，
	// 测量 offsetTop 相对最近的 position 祖先，容器自身必须 position:relative
	// （AppShell.module.css 的 .navigation）。
	const globalNavRef = useRef<HTMLElement>(null)
	const packageNavRef = useRef<HTMLElement>(null)
	const workNavRef = useRef<HTMLElement>(null)

	return (
		<div className={styles.shell}>
			<aside className={styles.sidebar}>
				<ScrollArea className={styles.sideScroll}>
					<div className={styles.sideContent}>
						<div className={styles.brand}>
							<img
								className="brand-mark-light"
								src={markLight}
								alt=""
								width={24}
								height={24}
							/>
							<img
								className="brand-mark-dark"
								src={markDark}
								alt=""
								width={24}
								height={24}
							/>
							<span>NOVELIVE</span>
						</div>
						<nav
							ref={globalNavRef}
							aria-label={t('全局导航')}
							className={styles.navigation}
						>
							<SlidingIndicator containerRef={globalNavRef} axis="y" />
							{navigation.map(({ to, icon, name, testId }) => (
								<NavItem
									key={to}
									to={to}
									end={to === '/'}
									icon={icon}
									testId={testId}
								>
									{t(name)}
								</NavItem>
							))}
						</nav>
						{packageSection && (
							<>
								<div
									className={`label-caps label-caps-zh ${styles.sectionTitle}`}
								>
									{routePackage && !work ? t('当前作品') : t('最近打开')}
								</div>
								<div className={styles.currentWork}>
									<div
										className={styles.workCover}
										data-testid="sidebar-package-cover"
									>
										<WorkCover
											seed={packageSection.workId}
											mainVisual={packageSection.mainVisual}
											compact
											surface="sidebar-package"
											testId="sidebar-package-cover-image"
										/>
									</div>
									<div className={styles.workText}>
										<div className={styles.workTitle}>
											{packageSection.title}
										</div>
										<div className={styles.workMeta}>
											{t(
												'v{{version}} · 已发布 {{published}} / {{chapters}} 章',
												{
													version: packageSection.version,
													published: packageSection.published,
													chapters: packageSection.chapters,
												},
											)}
										</div>
									</div>
									{switcher}
								</div>
								<nav
									ref={packageNavRef}
									aria-label={t('作品导航')}
									className={styles.navigation}
								>
									<SlidingIndicator containerRef={packageNavRef} axis="y" />
									<NavItem to="/?tab=imported" end icon={BookOpen}>
										{t('概览')}
									</NavItem>
									{packageSection.published > 0 && (
										<NavItem
											to={`/package/${packageSection.workId}/${packageSection.version}`}
											icon={PlayCircle}
										>
											{t('游玩')}
										</NavItem>
									)}
								</nav>
							</>
						)}
						{workId && showWork && !isImportedPackage && (
							<>
								<div
									className={`label-caps label-caps-zh ${styles.sectionTitle}`}
								>
									{routeWorkId ? t('当前作品') : t('最近打开')}
								</div>
								<div className={styles.currentWork}>
									<div
										className={styles.workCover}
										data-testid="sidebar-work-cover"
									>
										<WorkCover
											seed={workId}
											mainVisual={work?.mainVisual}
											compact
											surface="sidebar-work"
											testId="sidebar-work-cover-image"
										/>
									</div>
									<div className={styles.workText}>
										<div className={styles.workTitle}>
											{work?.title ?? formatWorkTitle(workTitles, workId)}
										</div>
										{work && (
											<div className={styles.workMeta}>
												{work.project
													? `${formatVolumeLabel({
															index: work.project.volumeIndex,
														})} · ${t('{{published}}/{{chapters}} 章', {
															published: work.published,
															chapters: work.chapters,
														})}`
													: t('已发布 {{published}} / {{chapters}} 章', {
															published: work.published,
															chapters: work.chapters,
														})}
											</div>
										)}
									</div>
									{switcher}
								</div>
								<nav
									ref={workNavRef}
									aria-label={t('作品导航')}
									className={styles.navigation}
								>
									<SlidingIndicator containerRef={workNavRef} axis="y" />
									<WorkNavItems
										workId={workId}
										work={work}
										worksLoaded={worksLoaded}
									/>
								</nav>
								{showAgent && (
									<button
										type="button"
										className={`glass-panel ${styles.agent}`}
										aria-pressed={agentVisible}
										onClick={() => setAgentOpen((open) => !open)}
									>
										<Sparkles aria-hidden="true" size={17} strokeWidth={1.8} />
										<span>Novelive Agent</span>
										<kbd>{isMacPlatform() ? '⌘J' : 'Ctrl+J'}</kbd>
									</button>
								)}
							</>
						)}
						{/* 还没有工程时预告作品分区的位置，免得不知道制作、编辑从哪里进 */}
						{worksLoaded &&
							works.length === 0 &&
							!showWork &&
							!packageSection && (
								<>
									<div
										className={`label-caps label-caps-zh ${styles.sectionTitle}`}
									>
										{t('创作')}
									</div>
									<NavLink
										to={productionRoutes.import}
										className={`glass-panel ${styles.firstWork}`}
										aria-label={t('开始第一部作品')}
										onClick={(event) => {
											if (!shouldHandleNavClick(event)) return
											event.preventDefault()
											navigate(productionRoutes.import)
										}}
									>
										<Plus aria-hidden="true" size={17} strokeWidth={1.8} />
										<span>
											<strong>{t('开始第一部作品')}</strong>
											<small>
												{t('建好工程后，这里会出现制作、编辑和设定集')}
											</small>
										</span>
									</NavLink>
								</>
							)}
						<div className={styles.footer}>
							<GlobalProductionQueue />
							<fieldset className={styles.themes} aria-label={t('主题')}>
								{themes.map(({ value, icon: Icon, name }) => (
									<button
										key={value}
										type="button"
										aria-label={t(name)}
										title={t(name)}
										aria-pressed={theme === value}
										onClick={() => {
											setTheme(value)
											if (ready && config && !('configError' in config)) {
												setPendingTheme(undefined)
												persistTheme(value)
											} else {
												setPendingTheme(value)
											}
										}}
									>
										<Icon aria-hidden="true" size={16} strokeWidth={1.8} />
									</button>
								))}
							</fieldset>
						</div>
						<p role="status" className={styles.announcer}>
							{ready ? t('创作端已就绪') : t('创作端未就绪')}
						</p>
					</div>
				</ScrollArea>
			</aside>
			<main className={styles.main}>
				{interruption && (
					<div className={styles.interruption} role="alert">
						<Banner
							kind="error"
							action={
								<>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => void runHostAction('openLogDir')}
									>
										{t('查看诊断信息')}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => void runHostAction('restartCreator')}
									>
										{t('重新启动')}
									</Button>
								</>
							}
						>
							{interruption === 'breaker'
								? t('创作端连续 3 次未能启动，自动重启已暂停。')
								: interruption === 'failed'
									? t('创作端启动失败。')
									: t('创作端已断开，正在尝试重新连接。')}
						</Banner>
					</div>
				)}
				{hostError && (
					<ErrorNotice message={hostError} onDismiss={() => setHostError('')} />
				)}
				<CreatorSlowNotice />
				{unhandledError && (
					<ErrorNotice
						error={unhandledError}
						onDismiss={() => setUnhandledError(undefined)}
					/>
				)}
				<ScrollArea viewportRef={mainScrollRef} className={styles.mainScroll}>
					<Outlet key={i18n.language} context={outletContext} />
				</ScrollArea>
				{agentPresence.mounted && panelWorkId && (
					<div className={styles.agentOverlay} data-state={agentPresence.state}>
						<div
							aria-hidden="true"
							className={styles.agentScrim}
							data-state={agentPresence.state}
						/>
						<AgentPanel
							key={panelWorkId}
							workId={panelWorkId}
							sessionRequest={agentSessionRequest}
							onSessionRequestConsumed={() => setAgentSessionRequest(undefined)}
							position={agentPosition}
							positionLive={
								agentPosition === undefined
									? true
									: agentPosition.kind === 'editor'
										? pathname.includes('/edit')
										: agentPosition.kind === 'visual'
											? pathname.includes('/visual')
											: pathname.includes('/bible')
							}
							modelMissing={
								config !== undefined &&
								!('configError' in config) &&
								!findAssignedModel(config, 'main') &&
								!config.models.main.model.trim()
							}
							full={agentFull}
							library={library}
							onToggleFull={() => setAgentFull((value) => !value)}
							onClose={closeAgent}
						/>
					</div>
				)}
			</main>
		</div>
	)
}
