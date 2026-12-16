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
import { useSearchParams } from 'react-router-dom'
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
export function Library({
	selectedWork,
	onSelectWork,
	play,
	go,
	hasModel,
}: {
	selectedWork?: LibrarySelection
	onSelectWork: (work: LibrarySelection) => void
	play: boolean
	go: (path: string) => void
	hasModel: boolean
}) {
	const { t } = useTranslation('library')
	const toast = useToast()
	const store = useLibraryStore()
	const queue = useQueue(store.status === 'ready' && store.works.length > 0)
	const [params] = useSearchParams()
	const {
		data: installed = [],
		error: failed,
		isLoading,
		mutate: refresh,
	} = useCachedQuery(installedKey, loadInstalled)
	const [tab, switchTo] = useState<'projects' | 'installed'>(
		params.get('tab') === 'installed' ? 'installed' : 'projects',
	)
	const [details, expand] = useState(params.get('details') ?? '')
	const [multi, manage] = useState(false)
	const [marked, mark] = useState<string[]>([])
	const [query, search] = useState('')
	const [pending, ask] = useState<Removal[]>([])
	const [busy, lock] = useState(false)
	const [readCounts, setReadCounts] = useState<Record<string, number>>({})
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
					return [id, 0] as const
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
			items: list
				.sort(
					(a, b) =>
						(a.project?.volumeIndex ?? 0) - (b.project?.volumeIndex ?? 0),
				)
				.map((book, index) => ({ book, part: index + 1 }))
				.filter(({ book }) => visible(book)),
		}))
		.filter(({ items }) => items.length)
	const packages = tab === 'installed'
	const filtered = packages
		? installed.filter(visible)
		: shelves.flatMap(({ items }) => items.map(({ book }) => book))
	const clear = () => {
		mark([])
		manage(false)
	}
	const request = (items: Book[], trash = false) => {
		if (!trash) {
			ask(
				items.map((book) =>
					'version' in book
						? { workId: book.workId, version: book.version }
						: { workId: book.workId },
				),
			)
			return
		}
		// Trash is directory-scoped. Forget sibling bindings before moving that folder once.
		const paths = new Set(
			items.flatMap((b) =>
				'project' in b && b.project ? [b.project.directory] : [],
			),
		)
		ask(
			[...paths].flatMap((path) => {
				const siblings = store.works.filter(
					(w) => w.project?.directory === path,
				)
				return siblings.map((w, i) => ({
					workId: w.workId,
					trash: i === siblings.length - 1,
				}))
			}),
		)
	}
	const confirm = async () => {
		lock(true)
		try {
			for (const item of pending)
				if (!(await remove(item)))
					toast(t('已从书库移除，但未能移入回收站。文件仍在原处。'))
		} catch {
			toast(t('未能完成全部操作，请检查书库后重试'))
		} finally {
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
				toggle={() => expand(details === id ? '' : id)}
				selected={
					selectedWork?.workId === book.workId &&
					selectedWork.imported === 'version' in book
				}
				multi={multi}
				checked={checked}
				manage={(trash) => request([book], trash)}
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
			onClick={() =>
				go(hasModel ? '/create' : '/settings/models?returnTo=/create')
			}
		>
			{t('新建作品')}
		</Button>
	)
	const trash = pending.some((item) => item.trash)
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
					title={hasModel ? t('制作组已就位') : t('接上模型，制作组就能开工')}
					text={
						hasModel ? undefined : t('只想游玩？导入作品包就能开始，无需模型。')
					}
					actions={
						<>
							{hasModel ? (
								createButton
							) : (
								<Button
									icon={Settings}
									variant={play ? 'secondary' : 'primary'}
									onClick={() => go('/settings/models')}
								>
									{t('前往模型设置')}
								</Button>
							)}
							{importButton}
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
											const vol =
												'version' in book
													? `v${book.version}`
													: book.project?.volumeTitle &&
															book.project.volumeTitle !== book.title
														? book.project.volumeTitle
														: undefined
											const read = readCounts[id]
											const progressLabel =
												read === undefined
													? undefined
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
														title: book.title,
													})}
													onClick={() => select(book)}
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
										size="sm"
										disabled={!marked.length}
										onClick={() =>
											request(
												store.works.filter((w) => marked.includes(identity(w))),
												true,
											)
										}
									>
										{t('移入回收站')}
									</Button>
								)}
								<Button
									variant="danger"
									size="sm"
									disabled={!marked.length}
									onClick={() =>
										request(books.filter((w) => marked.includes(identity(w))))
									}
								>
									{packages ? t('卸载') : t('移除工程')}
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
									<p>{t('无法访问工程文件夹')}</p>
									<Button
										onClick={async () => {
											try {
												await relocate(item.workId)
												await store.refresh()
											} catch {
												toast(t('文件夹中没有这部作品，请重新选择'))
											}
										}}
									>
										{t('重新定位')}
									</Button>
									<Button
										variant="ghost"
										onClick={() => ask([{ workId: item.workId }])}
									>
										{t('移除工程')}
									</Button>
								</Card>
							))}
							{shelves.map(({ key, items }) => (
								<section key={key}>
									{items[0].book.project && (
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
										{items.map(({ book, part }) => card(book, part))}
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
				title={uninstall ? t('卸载') : trash ? t('移入回收站') : t('移除工程')}
				message={
					uninstall
						? t('卸载所选作品，保留存档与已读记录。')
						: trash
							? t(
									'整个工程文件夹将移入回收站，包含同一工程的全部 {{count}} 部作品。',
									{ count: pending.length },
								)
							: t('仅从书库移除，保留工程文件。')
				}
				onConfirm={confirm}
				onCancel={() => ask([])}
				confirmTestId="library-confirm"
			/>
		</StandardPage>
	)
}
