import {
	ChevronDown,
	ChevronUp,
	Clapperboard,
	FolderOpen,
	Library,
	Play,
	Share2,
} from 'lucide-react'
import { type Ref, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { actionLabel } from '../../format/action'
import { chapterPrefix } from '../../format/chapter'
import { display } from '../../format/display'
import { humanizeError, localizedMessage } from '../../format/errors'
import {
	Button,
	Card,
	Checkbox,
	IconButton,
	ListRow,
	ProgressMeter,
	ScrollArea,
	StatusWord,
	type StatusWordTone,
	useToast,
	WorkCover,
} from '../../kit'
import { StoryLink } from '../story'
import {
	type Book,
	details,
	type Entry,
	openChapter,
	reveal,
	selection,
} from './books'
import s from './Library.module.css'

function useBookStatus(
	book: Book,
	entry?: Entry,
): { label: string; tone: StatusWordTone; action?: string } {
	const { t } = useTranslation('library')
	const [action, setAction] = useState<string>()
	const [stopped, setStopped] = useState('')
	const [issue, fail] = useState<string>()
	useEffect(() => {
		let active = true
		setStopped('')
		setAction(undefined)
		fail(undefined)
		if (!entry || 'version' in book) return
		const workId = book.workId
		const refresh = async () => {
			if (entry.state === 'running') {
				const view = await window.novelive.call('crew.overview', { workId })
					.promise
				if (active)
					setAction(
						view.roles.find((r) => r.status === 'running' && r.detail)?.detail,
					)
			} else if (entry.state === 'paused') {
				const ref = entry.resumeRefs.find((r) => r.chapterId)
				if (!ref) return
				const data = await window.novelive.call('production.playerStatus', {
					workId,
				}).promise
				if (active)
					setStopped(
						data.chapters.find((c) => c.chapterId === ref.chapterId)?.title ??
							'',
					)
			}
		}
		void refresh().catch((cause) => {
			if (active) fail(humanizeError(cause).message)
		})
		return () => {
			active = false
		}
	}, [book, entry])
	if ('version' in book) return { label: `v${book.version}`, tone: 'neutral' }
	if (issue)
		return { label: t('无法读取制作进度'), tone: 'warning', action: issue }
	const finished = book.chapters > 0 && book.published >= book.chapters
	if (entry) {
		switch (entry.state) {
			case 'running':
				return {
					label: t('制作中'),
					tone: 'accent',
					action: action && actionLabel(action),
				}
			case 'waiting_confirm':
				return {
					label: t('待确认'),
					tone: 'danger',
					action: book.reviewPending ? t('等待核对原文') : t('等待确认'),
				}
			case 'needs_attention':
				return {
					label: t('需要处理'),
					tone: 'danger',
					action: entry.issueKind
						? humanizeError(entry.issueKind).message
						: display(entry.reason),
				}
			case 'queued':
				return { label: t('排队中'), tone: 'neutral', action: t('排队中') }
			case 'paused':
				return {
					label: t('已停止'),
					tone: 'neutral',
					action: stopped
						? t('停止于 {{title}}', { title: stopped })
						: t('已停止'),
				}
			case 'done':
				return finished
					? { label: t('已完成'), tone: 'success' }
					: { label: t('已停止'), tone: 'neutral', action: t('已停止') }
		}
	}
	if (book.reviewPending)
		return {
			label: t('待确认'),
			tone: 'danger',
			action: t('等待核对原文'),
		}
	if (finished) return { label: t('已完成'), tone: 'success' }
	return { label: t('已停止'), tone: 'neutral', action: t('已停止') }
}

export function BookCard({
	book,
	part,
	entry,
	open,
	disclosureRef,
	selected,
	unread,
	multi,
	checked,
	select,
	toggle,
	manage,
}: {
	book: Book
	/** 系列里的第几部；没有系列标题的单部作品不给，改在详情里进系列总览。 */
	part?: number
	entry?: Entry
	open: boolean
	disclosureRef?: Ref<HTMLButtonElement>
	selected: boolean
	unread: boolean
	multi: boolean
	checked: boolean
	select: () => void
	toggle: () => void
	manage: (deleteProject: boolean) => void
}) {
	const { t } = useTranslation('library')
	const toast = useToast()
	const navigate = useNavigate()
	const [data, set] = useState<Awaited<ReturnType<typeof details>>>()
	const [error, fail] = useState('')
	const [directory, show] = useState('')
	const status = useBookStatus(book, entry)

	const work = selection(book)
	const volumeLabel =
		work.volumeTitle &&
		(part || work.volumeTitle !== work.title) &&
		[
			work.volumeTitle,
			part && t('第 {{index}} 部', { ns: 'series', index: part }),
		]
			.filter(Boolean)
			.join(' · ')
	const numbered = !data?.chapters.some((c) => chapterPrefix.test(c.title))
	const doneCount = 'version' in book ? book.playableCount : book.published
	const producing =
		!multi &&
		!('version' in book) &&
		!book.reviewPending &&
		(doneCount < book.chapters ||
			entry?.state === 'needs_attention' ||
			entry?.state === 'waiting_confirm')
	useEffect(() => {
		if (!open) return
		let active = true
		set(undefined)
		fail('')
		void details(book).then(
			(value) => {
				if (active) set(value)
			},
			(cause) => {
				if (active) fail(humanizeError(cause).message)
			},
		)
		return () => {
			active = false
		}
	}, [book, open])
	const play = async (chapterId?: string) => {
		try {
			if (!chapterId) {
				const chapters = data ?? (await details(book))
				chapterId = chapters.last?.playable
					? chapters.last.chapterId
					: chapters.chapters.find((c) => c.playable)?.chapterId
			}
			if (!chapterId) {
				toast(t('这部作品还没有可玩的章节。'))
				return
			}
			await openChapter(book, chapterId)
			select()
			// 只传播放身份与指定章；脚本和存档不写进浏览器历史。
			navigate('/player', {
				state: {
					player: {
						workId: book.workId,
						version: 'version' in book ? book.version : undefined,
						chapterId,
					},
				},
			})
		} catch (error) {
			toast(localizedMessage(error) ?? humanizeError(error).message)
		}
	}
	const share = () => {
		if ('version' in book) return
		select()
		navigate('/export')
	}
	return (
		<Card
			padding="compact"
			className={s.book}
			data-open={open || undefined}
			data-marked={(multi && checked) || undefined}
			data-testid="library-book"
		>
			<div className={s.summary}>
				<Button
					variant="unstyled"
					aria-label={work.title}
					aria-pressed={multi ? checked : selected}
					onClick={select}
					className={s.title}
				>
					<div className={s.art}>
						<WorkCover
							seed={work.workId}
							title={work.title}
							coverUrl={work.coverUrl}
							compact
						/>
					</div>
					<div className={s.fill}>
						<div className={s.metaRow}>
							<span className={s.volumeLabel}>{volumeLabel ?? ''}</span>
							<StatusWord tone={status.tone}>{status.label}</StatusWord>
						</div>
						<strong>{work.title}</strong>
						<p className={s.actionLine}>
							{status.action && status.action !== status.label
								? status.action
								: work.imported && doneCount < book.chapters
									? t('{{count}} / {{total}} 章可游玩', {
											count: doneCount,
											total: book.chapters,
										})
									: t('{{count}} 章可游玩', { count: doneCount })}
						</p>
						{!work.imported && (
							<div className={s.progressRow}>
								<ProgressMeter
									size="sm"
									value={doneCount}
									max={book.chapters}
									className={s.meter}
								/>
								<span className={`${s.progressLabel} tabular-nums`}>
									{t('已发布 {{count}} / {{total}} 章', {
										count: doneCount,
										total: book.chapters,
									})}
								</span>
							</div>
						)}
					</div>
				</Button>
				<div className={s.bookActions}>
					{!multi && !('version' in book) && book.reviewPending && (
						<Button
							size="sm"
							onClick={() => {
								select()
								navigate('/review/outline')
							}}
						>
							{t('继续核对')}
						</Button>
					)}
					{multi ? (
						<Checkbox label={t('选择')} checked={checked} onChange={select} />
					) : (
						<Button
							variant="unstyled"
							ref={disclosureRef}
							className={s.disclosure}
							size="sm"
							icon={open ? ChevronUp : ChevronDown}
							aria-expanded={open}
							onClick={toggle}
						>
							{t('简介与目录')}
						</Button>
					)}
					{producing && (
						<Button
							variant="ghost"
							size="sm"
							icon={Clapperboard}
							onClick={() => {
								select()
								navigate('/studio')
							}}
						>
							{t('去制作台')}
						</Button>
					)}
					{!multi && !producing && doneCount > 0 && (
						<StoryLink
							workId={book.workId}
							version={'version' in book ? book.version : undefined}
							onOpen={select}
						/>
					)}
					{!multi && doneCount > 0 && (
						<Button
							variant={work.imported ? 'secondary' : 'ghost'}
							size="sm"
							icon={Play}
							onClick={() => play()}
						>
							{unread ? t('开始游玩') : t('继续游玩')}
						</Button>
					)}
				</div>
			</div>
			{open && (
				<div className={s.details}>
					{error && (
						<div role="alert">
							{error}
							<Button
								onClick={async () => {
									try {
										set(await details(book))
										fail('')
									} catch {
										fail(t('无法读取目录与阅读进度'))
									}
								}}
							>
								{t('重试')}
							</Button>
						</div>
					)}
					{data && (
						<>
							{(data.excerpt || !work.imported) && (
								<p className={s.excerpt}>{data.excerpt || t('暂无简介')}</p>
							)}
							{data.progressCorrupt ? (
								<p role="status">
									{t('存档已损坏。进入播放器后可备份并重建。')}
								</p>
							) : (
								<div className={s.lineup}>
									<span>
										{data.last
											? t('最近阅读 · {{title}}', { title: data.last.title })
											: t('尚未阅读')}
									</span>
									<span className="tabular-nums">
										{t('已读 {{count}} / {{total}} 章', {
											count: data.read,
											total: data.chapters.length,
										})}
									</span>
								</div>
							)}
						</>
					)}
					{!('version' in book) && (
						<div className={s.tools}>
							{book.project && (
								<>
									{part === undefined && (
										<Button
											icon={Library}
											size="sm"
											onClick={() =>
												navigate(
													`/series?work=${encodeURIComponent(book.workId)}`,
												)
											}
										>
											{t('系列总览', { ns: 'series' })}
										</Button>
									)}
									<Button icon={Share2} size="sm" onClick={share}>
										{t('导出与分享')}
									</Button>
									<Button
										icon={FolderOpen}
										size="sm"
										onClick={async () => {
											try {
												show(
													(await reveal(book.project?.directory ?? '')) ?? '',
												)
											} catch {
												toast(t('无法打开文件夹'))
											}
										}}
									>
										{t('在文件夹中显示')}
									</Button>
								</>
							)}
							<Button size="sm" variant="ghost" onClick={() => manage(false)}>
								{t('从书库移除')}
							</Button>
							{book.project && (
								<Button size="sm" variant="danger" onClick={() => manage(true)}>
									{t('永久删除工程')}
								</Button>
							)}
						</div>
					)}
					{directory && <p className={s.location}>{directory}</p>}
					{data && data.chapters.length > 0 && (
						<ScrollArea
							className={s.chaptersScroll}
							viewportClassName={s.chaptersList}
						>
							{data.chapters.map((ch, index) => (
								<ListRow
									key={ch.chapterId}
									className={s.chapterRow}
									leading={
										numbered && (
											<span className={s.chapterNumber}>
												{t('第 {{index}} 章', {
													ns: 'format',
													index: index + 1,
												})}
											</span>
										)
									}
									title={ch.title}
									trailing={
										ch.playable ? (
											<IconButton
												icon={Play}
												size="sm"
												label={t('游玩')}
												onClick={() => play(ch.chapterId)}
											/>
										) : (
											<StatusWord tone="neutral">{t('未发布')}</StatusWord>
										)
									}
								/>
							))}
						</ScrollArea>
					)}
					{work.imported && (
						<div className={s.tools}>
							<Button size="sm" variant="ghost" onClick={() => manage(false)}>
								{t('卸载')}
							</Button>
						</div>
					)}
				</div>
			)}
		</Card>
	)
}
