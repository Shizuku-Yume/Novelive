import {
	ChevronLeft,
	ChevronRight,
	LibraryBig,
	ListChecks,
	PackageOpen,
	Plus,
	Settings,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { humanizeError, localizedMessage } from '../../format/errors'
import {
	invalidateCachedQuery,
	useCachedQuery,
} from '../../hooks/useCachedQuery'
import {
	Button,
	Card,
	ConfirmDialog,
	CREW_ROLE_IDS,
	CREW_ROLE_META,
	EmptyState,
	ExpandableSearch,
	IconButton,
	RoleAvatar,
	ScrollArea,
	SegmentedTabs,
	SelectionToolbar,
	Skeleton,
	StandardPage,
	useToast,
	WorkCover,
} from '../../kit'
import { onCreatorEvent, readInstalled } from './api'
import { BookCard } from './BookCard'
import {
	type Book,
	type Entry,
	identity,
	type Removal,
	relocate,
	remove,
	selection,
} from './books'
import styles from './Library.module.css'
import { type LibraryWork, useLibraryStore } from './useLibraryStore'

export type LibrarySelection = Pick<
	LibraryWork,
	'workId' | 'title' | 'imported' | 'published' | 'chapters'
> & { coverUrl?: string; volumeTitle?: string }
function LibraryNavLabel() {
	const { t } = useTranslation('library')
	return <>{t('书库')}</>
}
export const libraryRoute = {
	path: '/',
	nav: { path: '/', icon: LibraryBig, label: <LibraryNavLabel /> },
	Component: Library,
} as const

const installedKey = 'library:installed'
async function loadInstalled() {
	return (await readInstalled()) ?? []
}

function useQueue(enabled: boolean) {
	const [entries, set] = useState<Entry[]>([])
	const [error, fail] = useState(false)
	useEffect(() => {
		if (!enabled) return
		let active = true
		const read = () =>
			void window.novelive.call('crew.queue', {}).promise.then(
				(snapshot) => {
					if (active) {
						set(snapshot.entries)
						fail(false)
					}
				},
				() => {
					if (active) fail(true)
				},
			)
		read()
		const off = onCreatorEvent(({ event }) => {
			if (event.type === 'crew.queueChanged') {
				set(event.payload.entries)
				fail(false)
			}
			if (event.type === 'crew.summary') read()
		})
		return () => {
			active = false
			off()
		}
	}, [enabled])
	return { entries, error }
}
function Library({
	selectedWork,
	onSelectWork,
	closeWork,
	play,
	go,
	hasModel,
}: {
	selectedWork?: LibrarySelection
	onSelectWork: (work: LibrarySelection | undefined) => void
	closeWork: (id: string) => void
	play: boolean
	go: (path: string) => void
	hasModel: boolean
}) {
	const { t } = useTranslation('library')
	const toast = useToast()
	const store = useLibraryStore()
	useEffect(() => {
		if (!selectedWork || selectedWork.imported) return
		const { workId } = selectedWork
		if (
			store.unreadable.some(
				(entry) => entry.workId === workId && entry.reason !== 'unreadable',
			)
		) {
			closeWork(workId)
			onSelectWork(undefined)
		}
	}, [selectedWork, store.unreadable, onSelectWork, closeWork])
	useEffect(() => {
		const refresh = () => void store.refresh()
		window.addEventListener('focus', refresh)
		return () => window.removeEventListener('focus', refresh)
	}, [store.refresh])
	const queue = useQueue(store.status === 'ready' && store.works.length > 0)
	const [params] = useSearchParams()
	const navigate = useNavigate()
	const {
		data: installed = [],
		error: failed,
		isLoading,
		mutate: refresh,
	} = useCachedQuery(installedKey, loadInstalled)
	const [chosenTab, switchTo] = useState(
		params.get('tab') === 'installed' ||
			(selectedWork?.imported && !params.has('details'))
			? 'installed'
			: undefined,
	)
	// 只装作品包来玩的人没有工程，直接给他看装好的作品。
	const tab =
		chosenTab ??
		(installed.length && !store.works.length ? 'installed' : 'projects')
	const [details, expand] = useState(params.get('details') ?? '')
	const focusDetails = useRef(Boolean(details))
	const disclosure = useRef<HTMLButtonElement>(null)
	const [multi, manage] = useState(false)
	const [marked, mark] = useState<string[]>([])
	const [query, search] = useState('')
	const [pending, ask] = useState<Removal[]>([])
	const [busy, lock] = useState(false)
	const [readCounts, setReadCounts] = useState<Record<string, number | null>>(
		{},
	)
	const rail = useRef<HTMLDivElement>(null)
	const [canPage, setCanPage] = useState(false)
	const shift = (direction: number) => {
		const el = rail.current
		if (el) {
			const limit = el.scrollWidth - el.clientWidth
			const edge =
				direction > 0 ? el.scrollLeft >= limit - 1 : el.scrollLeft <= 0
			if (edge) el.scrollTo({ left: direction > 0 ? 0 : limit })
			else el.scrollBy({ left: direction * el.clientWidth })
		}
	}
	const [history, remember] = useState<string[]>(() =>
		JSON.parse(localStorage.getItem('novelive.recent') ?? '[]'),
	)
	// 壳层先恢复书库滚动位置，再对齐从系列或最近打开指定的目录。
	useEffect(() => {
		const button = disclosure.current
		if (!button || !focusDetails.current) return
		focusDetails.current = false
		button.focus({ preventScroll: true })
		button.scrollIntoView({ block: 'center' })
	})
	const books: Book[] = [...store.works, ...installed]
	const canSearch = books.length > 20
	const term = canSearch ? query.trim().toLowerCase() : ''
	const empty = !books.length && !store.unreadable.length
	const recent = books.slice().sort((a, b) => {
		const rank = (item: Book) =>
			history.includes(identity(item))
				? history.indexOf(identity(item))
				: history.length
		return rank(a) - rank(b)
	})
	const recentCount =
		store.status === 'ready' && !failed && !term ? recent.length : 0
	useEffect(() => {
		const el = rail.current
		if (!el || !recentCount) return
		const observer = new ResizeObserver(() =>
			setCanPage(el.scrollWidth > el.clientWidth),
		)
		observer.observe(el)
		return () => observer.disconnect()
	}, [recentCount])
	const recentIds = recent
		.slice(0, 12)
		.map((book) => identity(book))
		.join('\0')
	useEffect(() => {
		const progress = window.novelive.host.progress
		if (!progress || !recentIds) return
		let active = true
		const ids = recentIds.split('\0')
		void Promise.all(
			ids.map(async (id) => {
				try {
					const saved = await progress.load(id)
					return [
						id,
						new Set(saved?.read.map((p) => p.chapterId)).size,
					] as const
				} catch {
					return [id, null] as const
				}
			}),
		).then((pairs) => {
			if (active) setReadCounts(Object.fromEntries(pairs))
		})
		return () => {
			active = false
		}
	}, [recentIds])

	const select = (book: Book) => {
		const next = [
			identity(book),
			...history.filter((id) => id !== identity(book)),
		].slice(0, 40)
		remember(next)
		rail.current?.scrollTo({ left: 0 })
		localStorage.setItem('novelive.recent', JSON.stringify(next))
		onSelectWork(selection(book))
	}
	const visible = (book: Book) =>
		[
			book.title,
			...('project' in book
				? [book.project?.seriesTitle, book.project?.volumeTitle]
				: []),
		].some((v) => v?.toLowerCase().includes(term))
	const groups = new Map<string, LibraryWork[]>()
	for (const work of store.works) {
		const key = work.project?.directory ?? work.workId
		const list = groups.get(key) ?? []
		list.push(work)
		groups.set(key, list)
	}
	const shelves = [...groups]
		.map(([key, list]) => ({
			key,
			// 只有一部、又和系列同名的，不再单列一行标题。
			solo: list.length === 1 && list[0].project?.seriesTitle === list[0].title,
			items: list
				.sort(
					(a, b) =>
						(a.project?.volumeIndex ?? 0) - (b.project?.volumeIndex ?? 0),
				)
				.map((book, index) => ({ book, part: index + 1 }))
				.filter(({ book }) => visible(book)),
		}))
		.filter(({ items }) => items.length)
		.reduce<
			{
				key: string
				solo: boolean
				items: { book: LibraryWork; part: number }[]
			}[]
		>((rows, shelf) => {
			const last = rows.at(-1)
			if (shelf.solo && last?.solo) last.items.push(...shelf.items)
			else rows.push({ ...shelf })
			return rows
		}, [])
	const packages = tab === 'installed'
	const filtered = packages
		? installed.filter(visible)
		: shelves.flatMap(({ items }) => items.map(({ book }) => book))
	const clear = () => {
		mark([])
		manage(false)
	}
	const openRecent = (book: Book) => {
		select(book)
		if (!('version' in book)) {
			go('/work')
		} else if (book.playableCount) {
			// 不指定章节，由播放器按安装版本续读。
			navigate('/player', {
				state: { player: { workId: book.workId, version: book.version } },
			})
		} else {
			clear()
			switchTo('installed')
			focusDetails.current = true
			expand(identity(book))
		}
	}
	const request = (items: Book[], deleteProject = false) => {
		if (!deleteProject) {
			ask(
				items.map((book) =>
					'version' in book
						? { workId: book.workId, version: book.version }
						: { workId: book.workId },
				),
			)
			return
		}
		const projects = new Map<string, Removal>()
		for (const book of items) {
			if ('project' in book && book.project) {
				const projectDirectory = book.project.directory
				projects.set(projectDirectory, {
					workId: book.workId,
					projectDirectory,
				})
			}
		}
		ask([...projects.values()])
	}
	const confirm = async () => {
		lock(true)
		const removed = new Set<string>()
		try {
			for (const item of pending) {
				const ids = await remove(item)
				for (const id of ids) {
					removed.add(id)
					if (item.version === undefined) closeWork(id)
				}
				if (
					selectedWork &&
					selectedWork.imported === (item.version !== undefined) &&
					(item.version === undefined
						? ids.includes(selectedWork.workId)
						: item.workId === selectedWork.workId)
				)
					onSelectWork(undefined)
			}
		} catch (error) {
			toast(localizedMessage(error) ?? humanizeError(error).message)
		} finally {
			if (removed.size) {
				const next = history.filter((id) => !removed.has(id))
				remember(next)
				localStorage.setItem('novelive.recent', JSON.stringify(next))
				if (removed.has(details)) expand('')
			}
			invalidateCachedQuery(installedKey)
			await Promise.all([refresh(), store.refresh()])
			lock(false)
			ask([])
			clear()
		}
	}
	const card = (book: Book, part?: number) => {
		const id = identity(book)
		const checked = marked.includes(id)
		return (
			<BookCard
				key={id}
				book={book}
				part={part}
				entry={
					'version' in book
						? undefined
						: queue.entries.find((e) => e.workId === book.workId)
				}
				open={!multi && details === id}
				disclosureRef={details === id ? disclosure : undefined}
				toggle={() => expand(details === id ? '' : id)}
				selected={
					selectedWork?.workId === book.workId &&
					selectedWork.imported === 'version' in book
				}
				unread={readCounts[id] === 0}
				multi={multi}
				checked={checked}
				manage={(deleteProject) => request([book], deleteProject)}
				select={() =>
					multi
						? mark(
								checked ? marked.filter((key) => key !== id) : [...marked, id],
							)
						: select(book)
				}
			/>
		)
	}
	const importButton = (
		<Button
			icon={PackageOpen}
			variant={empty && play ? 'primary' : 'secondary'}
			onClick={() => go('/install')}
		>
			{t('导入作品包')}
		</Button>
	)
	const createButton = (
		<Button
			icon={Plus}
			variant={empty && play ? 'secondary' : 'primary'}
			onClick={() => go('/create')}
		>
			{t('新建作品')}
		</Button>
	)
	const deleting = pending.some((item) => item.projectDirectory !== undefined)
	const uninstall = pending.some((item) => item.version !== undefined)
	return (
		<StandardPage
			title={t('书库')}
			testId="library-page"
			scrollTestId="shell-content-scroll"
			actions={
				!empty &&
				!isLoading && (
					<>
						{canSearch && (
							<ExpandableSearch
								size="header"
								value={query}
								onChange={search}
								testId="library-search"
							/>
						)}
						{importButton}
						{createButton}
					</>
				)
			}
		>
			{store.status === 'loading' || isLoading ? (
				<div
					role="status"
					aria-label={t('正在读取书库')}
					data-testid="shell-skeleton"
				>
					<Skeleton height="tile" />
				</div>
			) : store.status === 'error' || failed ? (
				<div role="alert">
					{t('无法读取书库')}{' '}
					<Button onClick={() => Promise.all([store.refresh(), refresh()])}>
						{t('重试')}
					</Button>
				</div>
			) : empty ? (
				<EmptyState
					placement="page"
					visual={
						<ul className={styles.roles}>
							{CREW_ROLE_IDS.map((role) => (
								<li key={role}>
									<RoleAvatar
										role={role}
										size="lg"
										decorative
										className={styles.avatar}
									/>
									<span>{CREW_ROLE_META[role].label}</span>
								</li>
							))}
						</ul>
					}
					title={
						play
							? t('导入作品包，开始游玩')
							: hasModel
								? t('制作组已就位')
								: t('先选一本要改编的书')
					}
					text={
						play
							? t('选择 .novelive 文件，无需配置模型。')
							: hasModel
								? t(
										'新建作品后，可以先选一段看样片，也可以直接制作整章。配图可选。',
									)
								: t('选书无需模型。选好后可以先看样片，试写时再配置。')
					}
					actions={
						<>
							{play ? importButton : createButton}
							{play ? createButton : importButton}
							{!hasModel && !play && (
								<Button
									icon={Settings}
									variant="ghost"
									onClick={() => go('/settings/models')}
								>
									{t('前往模型设置')}
								</Button>
							)}
						</>
					}
				/>
			) : (
				<div className={styles.stack}>
					<div className={styles.shelfHead}>
						{recentCount > 0 && (
							<section>
								<div className={styles.lineup}>
									<h2>{t('最近打开')}</h2>
									<div className={styles.arrows}>
										<IconButton
											icon={ChevronLeft}
											disabled={!canPage}
											label={t('上一组')}
											onClick={() => shift(-1)}
										/>
										<IconButton
											icon={ChevronRight}
											label={t('下一组')}
											disabled={!canPage}
											onClick={() => shift(1)}
										/>
									</div>
								</div>
								<ScrollArea
									direction="horizontal"
									viewportClassName={styles.rail}
									viewportRef={rail}
									viewportTestId="library-recent"
								>
									<div className={styles.recent}>
										{recent.map((book) => {
											const id = identity(book)
											const source =
												'version' in book
													? `${t('导入的作品')} v${book.version}`
													: t('我的工程')
											const vol =
												!('version' in book) &&
												book.project?.volumeTitle &&
												book.project.volumeTitle !== book.title
													? book.project.volumeTitle
													: source
											const read = readCounts[id]
											const progressLabel =
												read === undefined
													? undefined
													: read === null
														? t('阅读进度无法读取')
														: read > 0
															? t('已读 {{count}} 章', { count: read })
															: t('未读')
											const subtitle =
												[vol, progressLabel].filter(Boolean).join(' · ') ||
												t('未读')
											return (
												<Card
													key={id}
													className={styles.mini}
													padding="none"
													aria-label={t('最近打开 · {{title}}', {
														title: `${book.title} · ${source}`,
													})}
													onClick={() => openRecent(book)}
												>
													<WorkCover
														seed={book.workId}
														size="sm"
														className={styles.smallArt}
														coverUrl={selection(book).coverUrl}
													/>
													<div className={styles.fill}>
														<strong>{book.title}</strong>
														<p>{subtitle}</p>
													</div>
												</Card>
											)
										})}
									</div>
								</ScrollArea>
							</section>
						)}
						<div className={styles.lineup}>
							<SegmentedTabs
								value={tab}
								items={[
									{ value: 'projects', label: t('我的工程') },
									{ value: 'installed', label: t('导入的作品') },
								]}
								onChange={(value) => {
									switchTo(value)
									clear()
									expand('')
								}}
							/>
							<Button
								icon={ListChecks}
								variant="ghost"
								onClick={() => (multi ? clear() : manage(true))}
							>
								{multi ? t('完成') : t('多选')}
							</Button>
						</div>
						{queue.error && <p role="alert">{t('无法读取制作进度')}</p>}
						{multi && (
							<SelectionToolbar
								open
								mode="batch"
								count={marked.length}
								onClear={clear}
							>
								<Button size="sm" onClick={() => mark(filtered.map(identity))}>
									{t('全选')}
								</Button>
								{!packages && (
									<Button
										variant="danger"
										size="sm"
										disabled={!marked.length}
										onClick={() =>
											request(
												store.works.filter((w) => marked.includes(identity(w))),
												true,
											)
										}
									>
										{t('永久删除工程')}
									</Button>
								)}
								<Button
									variant={packages ? 'danger' : 'secondary'}
									size="sm"
									disabled={!marked.length}
									onClick={() =>
										request(books.filter((w) => marked.includes(identity(w))))
									}
								>
									{packages ? t('卸载') : t('从书库移除')}
								</Button>
							</SelectionToolbar>
						)}
					</div>
					{packages ? (
						<div className={styles.works}>
							{installed.filter(visible).map((book) => card(book))}
						</div>
					) : (
						<>
							{store.unreadable.map((item) => (
								<Card key={item.workId} className={styles.lineup}>
									<strong>{item.title || t('失联工程')}</strong>
									<p>
										{item.reason === 'missing-directory'
											? t('工程文件夹找不到了，可能已移动。')
											: item.reason === 'not-a-project'
												? t('原位置已不是有效的工程。')
												: item.reason === 'work-not-found'
													? t('工程仍在，但找不到这部作品。')
													: t('工程无法读取，请检查文件或从备份恢复。')}
									</p>
									<Button
										onClick={async () => {
											try {
												await relocate(item.workId)
												await store.refresh()
											} catch (error) {
												toast(
													localizedMessage(error) ??
														humanizeError(error).message,
												)
											}
										}}
									>
										{t('重新定位')}
									</Button>
									<Button
										variant="ghost"
										onClick={() => ask([{ workId: item.workId }])}
									>
										{t('从书库移除')}
									</Button>
								</Card>
							))}
							{shelves.map(({ key, solo, items }) => (
								<section key={key}>
									{!solo && items[0].book.project && (
										<Button
											variant="unstyled"
											className={styles.series}
											aria-label={t('系列总览 · {{title}}', {
												title: items[0].book.project.seriesTitle,
											})}
											onClick={() =>
												go(
													`/series?work=${encodeURIComponent(items[0].book.workId)}`,
												)
											}
										>
											{items[0].book.project.seriesTitle}
											<ChevronRight size={17} strokeWidth={1.8} />
										</Button>
									)}
									<div className={styles.works}>
										{items.map(({ book, part }) =>
											card(book, solo ? undefined : part),
										)}
									</div>
								</section>
							))}
						</>
					)}
					{!filtered.length && (packages || !store.unreadable.length) && (
						<EmptyState
							text={
								term
									? t('没有匹配的作品')
									: packages
										? t('尚未导入作品包')
										: t('尚未创建工程')
							}
						/>
					)}
				</div>
			)}
			<ConfirmDialog
				open={pending.length > 0}
				busy={busy}
				danger
				title={
					uninstall ? t('卸载') : deleting ? t('永久删除工程') : t('从书库移除')
				}
				confirmLabel={deleting ? t('永久删除') : undefined}
				message={
					uninstall ? (
						t('卸载所选作品，保留存档与已读记录。')
					) : deleting ? (
						<>
							{t('将永久删除以下工程文件夹及其中的全部作品和文件，无法撤销。')}
							{pending.map((item) => (
								<span key={item.workId} className={styles.location}>
									{item.projectDirectory}
								</span>
							))}
						</>
					) : (
						t('仅从书库移除，保留工程文件。')
					)
				}
				onConfirm={confirm}
				onCancel={() => ask([])}
				confirmTestId="library-confirm"
			/>
		</StandardPage>
	)
}
