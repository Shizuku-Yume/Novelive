import type { CommandOutput } from '@novelive/creator/contract'
import { Check, ChevronRight, FolderOpen, Plus, Users } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import { coverImageUrl } from '../../hooks/coverImage'
import {
	Button,
	Card,
	EmptyState,
	ExpandableSearch,
	Modal,
	ProgressMeter,
	ScrollArea,
	StandardPage,
	StatusWord,
	type StatusWordTone,
	WorkCover,
} from '../../kit'
import { useLibraryStore } from '../library'
import s from './Series.module.css'

type View = CommandOutput<'crew.series'>
type QueueEntry = CommandOutput<'crew.queue'>['entries'][number]
export type Target = CommandOutput<'import.target'> & {
	workId?: string
	volumeCount?: number
	works?: number
	chapters?: number
	updated?: number
	coverUrl?: string
}

function useSeries(workId?: string) {
	const [view, setView] = useState<View>()
	const [error, setError] = useState('')
	useEffect(() => {
		setView(undefined)
		setError('')
		if (!workId) return
		let active = true
		let cancel: (() => void) | undefined
		const refresh = () => {
			cancel?.()
			const read = window.novelive.call('crew.series', { workId })
			cancel = read.cancel
			void read.promise.then(
				(value) => {
					if (active && cancel === read.cancel) {
						setView(value)
						setError('')
					}
				},
				(cause) => {
					if (active && cancel === read.cancel)
						setError(humanizeError(cause).message)
				},
			)
		}
		const off = window.novelive.on('creator.ready', refresh)
		refresh()
		return () => {
			active = false
			off()
			cancel?.()
		}
	}, [workId])
	return { view, error }
}

function useQueueEntries(enabled: boolean) {
	const [entries, setEntries] = useState<QueueEntry[]>([])
	useEffect(() => {
		if (!enabled) return
		let active = true
		const read = window.novelive.call('crew.queue', {})
		void read.promise.then(
			(snapshot) => {
				if (active) setEntries(snapshot.entries)
			},
			() => {
				if (active) setEntries([])
			},
		)
		return () => {
			active = false
			read.cancel()
		}
	}, [enabled])
	return entries
}

function workStatus(
	t: (key: string) => string,
	published: number,
	total: number,
	entry?: QueueEntry,
	reviewPending?: boolean,
): { label: string; tone: StatusWordTone } {
	if (entry) {
		if (entry.state === 'running') return { label: t('制作中'), tone: 'accent' }
		if (entry.state === 'waiting_confirm' || entry.state === 'needs_attention')
			return { label: t('待确认'), tone: 'danger' }
		if (entry.state === 'queued') return { label: t('排队中'), tone: 'neutral' }
	}
	if (total > 0 && published >= total)
		return { label: t('已完成'), tone: 'success' }
	if (reviewPending) return { label: t('待确认'), tone: 'danger' }
	return { label: t('已停止'), tone: 'neutral' }
}

function coverOf(cover: View['cover']) {
	return cover
		? coverImageUrl({ src: cover.src, version: cover.revision })
		: undefined
}

function PendingCount({ view }: { view: View }) {
	const { t } = useTranslation('series')
	const [total, setTotal] = useState<number>()
	const [failed, setFailed] = useState(false)
	useEffect(() => {
		let active = true
		// actionableCount counts all open items, independent of the page size.
		const calls = view.volumes.flatMap((volume) =>
			volume.works.map(({ workId }) =>
				window.novelive.call('crew.items', { workId, limit: 1 }),
			),
		)
		void Promise.all(calls.map((c) => c.promise)).then(
			(results) => {
				if (active)
					setTotal(results.reduce((sum, r) => sum + r.actionableCount, 0))
			},
			() => {
				if (active) setFailed(true)
			},
		)
		return () => {
			active = false
			for (const call of calls) call.cancel()
		}
	}, [view])
	return failed ? (
		<span role="alert">{t('无法读取待确认项')}</span>
	) : (
		<strong className="tabular-nums">{total}</strong>
	)
}

function Contents({
	view,
	entries,
	reviewMap,
	open,
}: {
	view: View
	entries: QueueEntry[]
	reviewMap: Map<string, boolean>
	open?: (id: string) => void
}) {
	const { t } = useTranslation('series')
	const { totals } = view
	const sharedCharacters = view.characters.filter((c) => c.workCount > 1)
	const flatWorks = view.volumes.flatMap((volume) =>
		volume.works.map((work) => ({ volume, work })),
	)
	const workTitleById = new Map(
		flatWorks.map(({ work }) => [work.workId, work.title]),
	)
	return (
		<div className={s.stack}>
			<div className={s.stats}>
				<div className={s.seriesArt}>
					<WorkCover
						seed={view.title}
						title={view.title}
						compact
						coverUrl={coverOf(view.cover)}
					/>
				</div>
				{[
					[t('作品'), totals.works],
					[t('总章数'), totals.chapters],
					[t('已发布'), totals.published],
				].map(([label, value]) => (
					<div key={label}>
						{label}
						<strong className="tabular-nums">{value}</strong>
					</div>
				))}
				<div>
					{t('待确认')}
					<PendingCount view={view} />
				</div>
			</div>
			<section className={s.group}>
				<h2>{t('阅读顺序')}</h2>
				<div className={s.worksGrid}>
					{flatWorks.map(({ volume, work }, index) => {
						const published = work.chapters.filter((c) => c.published).length
						const total = work.chapters.length
						const status = workStatus(
							t,
							published,
							total,
							entries.find((e) => e.workId === work.workId),
							reviewMap.get(work.workId),
						)
						return (
							<Card
								key={work.workId}
								className={s.workCard}
								padding="none"
								onClick={open ? () => open(work.workId) : undefined}
							>
								<div className={s.art}>
									<WorkCover
										seed={work.workId}
										compact
										title={work.title}
										coverUrl={coverOf(work.cover)}
										imageClassName={s.workImage}
									/>
								</div>
								<div className={s.workBody}>
									<div className={s.workTop}>
										<span className={s.workOrder}>
											{`${volume.title} · ${t('第 {{index}} 部', { index: index + 1 })}`}
										</span>
										<StatusWord tone={status.tone}>{status.label}</StatusWord>
									</div>
									<div className={s.workTitleRow}>
										<strong className={s.workTitle} title={work.title}>
											{work.title}
										</strong>
										{open && (
											<ChevronRight
												size={16}
												strokeWidth={1.8}
												aria-hidden="true"
												className={s.chevron}
											/>
										)}
									</div>
									<div className={s.workProgress}>
										<ProgressMeter
											size="sm"
											value={published}
											max={total}
											className={s.meter}
										/>
										<span className={`${s.progressLabel} tabular-nums`}>
											{t('{{count}} / {{total}} 章', {
												count: published,
												total,
											})}
										</span>
									</div>
								</div>
							</Card>
						)
					})}
				</div>
			</section>
			<section className={s.group}>
				<h2>{t('共用角色')}</h2>
				{sharedCharacters.length ? (
					<Card padding="none" className={s.charactersCard}>
						<div className={s.charactersGrid}>
							{sharedCharacters.map((c) => {
								const appearances = c.workIds
									.map((id) => workTitleById.get(id))
									.filter((title): title is string => Boolean(title))
								return (
									<div className={s.characterItem} key={c.characterId}>
										<span className={s.charAvatar} aria-hidden="true">
											{[...c.name][0] ?? '?'}
										</span>
										<div className={s.characterInfo}>
											<strong>{c.name}</strong>
											{appearances.length > 0 && (
												<p className={s.characterWorks}>
													{appearances.join(' · ')}
												</p>
											)}
											<p>{t('出场 {{count}} 部', { count: c.workCount })}</p>
										</div>
									</div>
								)
							})}
						</div>
					</Card>
				) : (
					<EmptyState icon={Users} text={t('还没有角色设定')} />
				)}
			</section>
		</div>
	)
}

function PickerPreview({ view }: { view: View }) {
	const { t } = useTranslation('series')
	const { totals, characters } = view
	const flatWorks = view.volumes.flatMap((volume) =>
		volume.works.map((work) => ({ volume, work })),
	)
	return (
		<div className={s.previewStack}>
			<div className={s.previewHead}>
				<h2>{view.title}</h2>
				<p className="tabular-nums">
					{t('{{volumes}} 卷 · {{works}} 部作品 · 共 {{chapters}} 章', {
						volumes: totals.volumes,
						works: totals.works,
						chapters: totals.chapters,
					})}
				</p>
			</div>
			<div className={s.previewWorks}>
				{flatWorks.map(({ volume, work }) => (
					<div key={work.workId} className={s.previewWork}>
						<div className={s.previewCover}>
							<WorkCover
								seed={work.workId}
								compact
								title={work.title}
								coverUrl={coverOf(work.cover)}
							/>
						</div>
						<strong className={s.previewWorkTitle} title={work.title}>
							{work.title}
						</strong>
						<p className={`${s.previewWorkMeta} tabular-nums`}>
							{volume.title === work.title
								? t('{{count}} 章', { count: work.chapters.length })
								: t('{{volume}} · {{count}} 章', {
										volume: volume.title,
										count: work.chapters.length,
									})}
						</p>
					</div>
				))}
			</div>
			<div className={s.previewCharacters}>
				<h3>{t('共用角色')}</h3>
				{characters.length ? (
					<div className={s.previewCharGrid}>
						{characters.map((c) => (
							<div key={c.characterId} className={s.previewChar}>
								<span className={s.charAvatar} aria-hidden="true">
									{[...c.name][0] ?? '?'}
								</span>
								<strong>{c.name}</strong>
								<p>{t('出场 {{count}} 部', { count: c.workCount })}</p>
							</div>
						))}
					</div>
				) : (
					<EmptyState text={t('还没有角色设定')} />
				)}
			</div>
		</div>
	)
}

export function Series({
	go,
	back,
}: {
	go: (path: string) => void
	back: () => void
}) {
	const { t } = useTranslation('series')
	const [query] = useSearchParams()
	const id = query.get('work')
	const { view, error } = useSeries(id ?? undefined)
	const entries = useQueueEntries(Boolean(view))
	const store = useLibraryStore()
	const reviewMap = new Map(store.works.map((w) => [w.workId, w.reviewPending]))
	return (
		<StandardPage
			title={view?.title || t('系列总览')}
			parentLabel={t('书库')}
			onBack={back}
			actions={
				view && (
					<Button
						icon={Plus}
						variant="primary"
						onClick={() => go(`/create?join=${encodeURIComponent(id ?? '')}`)}
					>
						{t('加入一部作品')}
					</Button>
				)
			}
		>
			{view ? (
				<Contents
					view={view}
					entries={entries}
					reviewMap={reviewMap}
					open={(key) => go(`/?details=${encodeURIComponent(key)}`)}
				/>
			) : (
				(!id || error) && <p role="alert">{error || t('无法读取系列')}</p>
			)}
		</StandardPage>
	)
}

export function SeriesPicker({
	select,
	close,
	initial,
}: {
	select: (target: Target) => void
	close: () => void
	initial?: Target
}) {
	const { t, i18n } = useTranslation('series')
	const store = useLibraryStore()
	const [query, setQuery] = useState('')
	const [selected, setSelected] = useState<Target | undefined>(initial)
	const [issue, setIssue] = useState(false)
	const groups = new Map<string, Target>()
	for (const work of store.works) {
		const p = work.project
		if (!p) continue
		const previous = groups.get(p.directory)
		if (previous) {
			previous.works = (previous.works ?? 0) + 1
			previous.chapters = (previous.chapters ?? 0) + work.chapters
			if (!previous.coverUrl && work.mainVisual)
				previous.coverUrl = coverImageUrl(work.mainVisual)
		} else
			groups.set(p.directory, {
				works: 1,
				chapters: work.chapters,
				updated: work.lastActivityAt,
				workId: work.workId,
				projectDir: p.directory,
				seriesId: p.seriesId,
				title: p.seriesTitle,
				coverUrl: coverImageUrl(work.mainVisual),
			})
	}
	const options = [...groups.values()].filter((item) =>
		item.title.toLowerCase().includes(query.trim().toLowerCase()),
	)
	const target = selected ?? options[0]
	const { view, error } = useSeries(target?.workId)
	const highlighted = useCallback((option: HTMLButtonElement | null) => {
		option?.scrollIntoView({ block: 'nearest' })
	}, [])
	const choose = async () => {
		const projectDir = await window.novelive.pickFolder()
		if (!projectDir) return
		try {
			const info = await window.novelive.call('import.target', { projectDir })
				.promise
			setSelected(groups.get(info.projectDir) ?? info)
			setIssue(false)
		} catch {
			setIssue(true)
		}
	}
	return (
		<Modal
			open
			size="picker"
			title={t('加入已有系列')}
			onClose={close}
			footer={
				<>
					<Button
						variant="ghost"
						icon={FolderOpen}
						className={s.footerStart}
						onClick={choose}
					>
						{t('选择已有工程')}
					</Button>
					<Button variant="ghost" onClick={close}>
						{t('取消')}
					</Button>
					<Button
						variant="primary"
						icon={Check}
						disabled={!target || (!!target.workId && !view)}
						onClick={() =>
							target && select({ ...target, volumeCount: view?.totals.volumes })
						}
					>
						{t('确定')}
					</Button>
				</>
			}
		>
			<div className={s.pickerWrap}>
				{issue && (
					<div role="alert" className={s.pickerAlert}>
						{t('未找到有效工程，请重新选择文件夹')}
					</div>
				)}
				<div className={s.picker}>
					<div className={s.pickerSidebar}>
						{groups.size > 20 && (
							<div className={s.pickerSearch}>
								<ExpandableSearch
									value={query}
									onChange={(value) => {
										setSelected(undefined)
										setQuery(value)
									}}
								/>
							</div>
						)}
						<ScrollArea className={s.pickerScroll} viewportClassName={s.list}>
							{options.map((item) => (
								<Button
									key={item.projectDir}
									variant="unstyled"
									className={s.option}
									ref={
										item.projectDir === target?.projectDir
											? highlighted
											: undefined
									}
									aria-pressed={item.projectDir === target?.projectDir}
									onClick={() => setSelected(item)}
								>
									<WorkCover
										size="sm"
										className={s.optionArt}
										seed={item.title}
										coverUrl={item.coverUrl}
									/>
									<span className={s.optionInfo}>
										<strong title={item.title}>{item.title}</strong>
										<p className="tabular-nums">
											{t('{{count}} 部 · {{total}} 章', {
												count: item.works,
												total: item.chapters,
											})}
										</p>
									</span>
									{item.updated ? (
										<span className={`${s.optionDate} tabular-nums`}>
											{t('最近活动 {{date}}', {
												date: new Intl.DateTimeFormat(i18n.language, {
													month: 'numeric',
													day: 'numeric',
												}).format(item.updated),
											})}
										</span>
									) : null}
								</Button>
							))}
							{!options.length && <EmptyState text={t('没有匹配的系列')} />}
						</ScrollArea>
					</div>
					<ScrollArea className={s.pickerScroll} viewportClassName={s.preview}>
						{error || store.status === 'error' ? (
							<div role="alert">{t('无法读取系列')}</div>
						) : view ? (
							<PickerPreview view={view} />
						) : target && !target.workId ? (
							<div className={s.previewHead}>
								<h2>{target.title}</h2>
								<p>{target.projectDir}</p>
							</div>
						) : null}
					</ScrollArea>
				</div>
			</div>
		</Modal>
	)
}
