import { Bell, ChevronRight, type LucideIcon, Paperclip } from 'lucide-react'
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
import { AlertPopover } from '../features/alerts'
import { useSessions } from '../features/sessions'
import {
	ButtonLink,
	ChatPanel,
	type CrewRoleId,
	IconButton,
	SlidingIndicator,
	WorkCover,
} from '../kit'
import { type AttachmentOrigin, attachToOrigin } from './attachment-origin'
import markLight from './brand/novelive-mark.svg'
import markDark from './brand/novelive-mark-dark.svg'
import { useShellNavigation } from './navigation'
import styles from './V8Shell.module.css'

export type ShellNavItem = { path: string; label: ReactNode; icon: LucideIcon }
export type CurrentWork = {
	workId: string
	title: string
	imported: boolean
	published: number
	chapters: number
	coverUrl?: string
	volumeTitle?: string
}
type ShellContent = {
	go: (to: string) => void
	back: () => void
	currentWork: CurrentWork | undefined
	selectWork: (work: CurrentWork | undefined) => void
	closeWork: (id: string) => void
}
export type SessionHost = {
	role: CrewRoleId
	title: string
	body?: ReactNode
	footer?: ReactNode
	attachment?: {
		origin: AttachmentOrigin
		pick: () => Promise<readonly File[]>
		commit: (origin: AttachmentOrigin, files: readonly File[]) => Promise<void>
	}
}

export function V8Shell({
	nav,
	renderWork,
	slot,
	notifications,
	themeControl,
	parent: routeParent,
	render,
}: {
	nav: ShellNavItem[]
	renderWork?: (
		work: CurrentWork,
		openSession: (session: SessionHost) => void,
		onChange: (work: CurrentWork) => void,
	) => ReactNode
	slot: (go: (to: string) => void) => ReactNode
	notifications?: ReactNode | ((close: () => void) => ReactNode)
	themeControl: ReactNode
	parent?: string
	render: (context: ShellContent) => ReactNode
}) {
	const { t } = useTranslation('shell')
	const { pathname, search, state } = useLocation()
	const params = new URLSearchParams(search)
	const parent =
		pathname === '/settings/models' && params.get('returnTo') === '/create'
			? params.has('resume')
				? '/create?resume=1'
				: '/create'
			: routeParent
	const navigate = useNavigate()
	const { closeWork } = useSessions()
	const returnToPlayer = pathname === '/script' && state?.fromPlayer === true
	const { content, go, remember } = useShellNavigation()
	const bell = useRef<HTMLButtonElement>(null)
	const sidebar = useRef<HTMLElement>(null)
	const navList = useRef<HTMLDivElement>(null)
	const [alerts, setAlerts] = useState(false)
	const [currentWork, setCurrentWork] = useState<CurrentWork>()
	const [session, setSession] = useState<SessionHost>()
	const [maximized, setMaximized] = useState(false)
	// 播放与互动都铺满窗口，外壳和它的快捷键一起让开。
	const onStage = pathname === '/player' || pathname === '/story'
	const closeAlerts = useCallback(() => setAlerts(false), [])
	const closeSession = useCallback(() => setSession(undefined), [])
	const attachment = session?.attachment
	useEffect(() => {
		if (pathname !== '/player')
			sidebar.current
				?.querySelector('[aria-current="page"]')
				?.scrollIntoView({ block: 'nearest' })
	}, [pathname])
	// 新页面一显示，Esc 就必须和该页的返回按钮使用同一父级。
	useLayoutEffect(() => {
		if (onStage || (!parent && !currentWork) || alerts || session) return
		const keydown = (event: KeyboardEvent) => {
			if (
				event.key !== 'Escape' ||
				event.defaultPrevented ||
				document.querySelector('[data-testid="shell-session"]') ||
				document.querySelector('[aria-modal="true"]:not([data-state="exit"])')
			)
				return
			event.preventDefault()
			if (returnToPlayer) navigate(-1)
			else if (parent) go(parent)
			else setCurrentWork(undefined)
		}
		window.addEventListener('keydown', keydown)
		return () => window.removeEventListener('keydown', keydown)
	}, [
		alerts,
		currentWork,
		go,
		parent,
		session,
		onStage,
		returnToPlayer,
		navigate,
	])
	if (onStage)
		return render({
			go,
			back: () => go('/'),
			currentWork,
			selectWork: setCurrentWork,
			closeWork,
		})
	return (
		<div
			className={styles.shell}
			data-testid="v8-shell"
			data-notifications-open={alerts || undefined}
		>
			<aside
				ref={sidebar}
				className={styles.sidebar}
				data-testid="shell-sidebar"
			>
				<div className={styles.brand}>
					<span className={styles.wordmark}>
						<img src={markLight} alt="" className={styles.lightMark} />
						<img src={markDark} alt="" className={styles.darkMark} />
						NOVELIVE
					</span>
					<IconButton
						ref={bell}
						icon={Bell}
						iconSize={18}
						label={t('通知')}
						aria-expanded={alerts}
						onClick={() => setAlerts(!alerts)}
					/>
				</div>
				<nav className={styles.navigation} aria-label={t('主导航')}>
					<div ref={navList} className={styles.navList}>
						<SlidingIndicator
							containerRef={navList}
							activeSelector='[aria-current="page"]'
						/>
						{nav.map(({ path, label, icon: Icon }) => (
							<ButtonLink
								key={path}
								variant="navigation"
								aria-current={pathname === path ? 'page' : undefined}
								to={path}
								onClick={remember}
							>
								<Icon size={18} strokeWidth={1.8} aria-hidden="true" />
								{label}
							</ButtonLink>
						))}
					</div>
					{currentWork && !currentWork.imported && (
						<section
							className={styles.currentWork}
							data-testid="shell-current-work"
						>
							<h2 className={styles.sectionLabel}>
								{nav.some(({ path }) => path === pathname)
									? t('最近打开')
									: t('当前作品')}
							</h2>
							<ButtonLink
								variant="unstyled"
								className={styles.workCard}
								aria-label={t('打开{{title}}的作品页', {
									title: currentWork.title,
								})}
								aria-current={pathname === '/work' ? 'page' : undefined}
								to="/work"
								onClick={remember}
							>
								<WorkCover
									size="sm"
									seed={currentWork.workId}
									title={currentWork.title}
									coverUrl={currentWork.coverUrl}
									surface="sidebar"
								/>
								<span className={styles.workName}>
									<strong>{currentWork.title}</strong>
									<span className={styles.workMeta}>
										{currentWork.volumeTitle &&
											currentWork.volumeTitle !== currentWork.title && (
												<>{currentWork.volumeTitle} · </>
											)}
										{t('{{published}} / {{chapters}} 章', {
											published: currentWork.published,
											chapters: currentWork.chapters,
										})}
									</span>
								</span>
								<ChevronRight
									className={styles.workChevron}
									aria-hidden="true"
								/>
							</ButtonLink>
							<h2 className={styles.sectionLabel}>{t('编辑')}</h2>
							{renderWork?.(
								currentWork,
								(target) => {
									setMaximized(false)
									setSession(target)
								},
								setCurrentWork,
							)}
						</section>
					)}
				</nav>
				<div className={styles.footer}>
					<div data-testid="shell-production-slot">{slot(go)}</div>
					{themeControl}
				</div>
			</aside>
			<main ref={content} className={styles.content} onScrollCapture={remember}>
				{render({
					go,
					back: () => {
						if (parent) go(parent)
					},
					currentWork,
					closeWork,
					selectWork: (work) => {
						if (
							currentWork?.workId !== work?.workId ||
							currentWork?.imported !== work?.imported
						)
							setSession(undefined)
						setCurrentWork(work)
					},
				})}
			</main>
			<AlertPopover
				open={alerts}
				anchorRef={bell}
				boundaryRef={sidebar}
				placement="right-start"
				onClose={closeAlerts}
				title={t('通知')}
				closeLabel={t('关闭')}
				testId="shell-notifications"
			>
				{typeof notifications === 'function'
					? notifications(closeAlerts)
					: (notifications ?? (
							<p className={styles.emptyNotifications}>{t('暂无通知')}</p>
						))}
			</AlertPopover>
			<ChatPanel
				open={Boolean(session)}
				role={session?.role}
				title={session?.title}
				maximized={maximized}
				onMaximizeChange={setMaximized}
				onClose={alerts ? undefined : closeSession}
				footer={
					attachment ? (
						<div className={styles.attachmentFooter}>
							<IconButton
								icon={Paperclip}
								label={t('添加附件')}
								onClick={() =>
									void attachToOrigin(
										attachment.origin,
										attachment.pick,
										attachment.commit,
									)
								}
							/>
							{session?.footer}
						</div>
					) : (
						session?.footer
					)
				}
				testId="shell-session"
			>
				{session?.body}
			</ChatPanel>
		</div>
	)
}
