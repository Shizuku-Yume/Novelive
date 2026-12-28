import type {
	CommandInput,
	CommandOutput,
	SourceCitation,
} from '@novelive/creator/contract'
import {
	BookOpenText,
	MessageCircle,
	MessageSquareQuote,
	Search,
	X,
} from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { humanizeError } from '../../format/errors'
import {
	Button,
	ChapterNav,
	Citation,
	ErrorNotice,
	ExpandableSearch,
	IconButton,
	Pane,
	ReadingColumn,
	SelectionToolbar,
	Skeleton,
	WorkbenchPage,
	ZoomImage,
} from '../../kit'
import { useSessions } from '../sessions'
import {
	call,
	chapterKey,
	directory,
	type Hit,
	type Paragraph,
	type Position,
	resolved,
	type Series,
} from './api'
import s from './Source.module.css'

type Point = CommandInput<'source.captureCitation'>['from']
type Selected = { from: Point; to: Point; x: number; y: number }
type Reference = NonNullable<
	CommandOutput<'bibleAssets.list'>['citations']
>[number] & { excerpt?: string }
function point(node: Node, offset: number): Point | undefined {
	const el = (
		node instanceof Element ? node : node.parentElement
	)?.closest<HTMLElement>('[data-paragraph]')
	if (!el?.dataset.paragraph || !el.dataset.chapter) return
	const range = document.createRange()
	range.selectNodeContents(el)
	range.setEnd(node, offset)
	return {
		chapterId: el.dataset.chapter,
		paragraphId: el.dataset.paragraph,
		offset: range.toString().length,
	}
}
function selection() {
	const value = document.getSelection()
	if (!value?.rangeCount || value.isCollapsed) return
	const range = value.getRangeAt(0)
	const from = point(range.startContainer, range.startOffset)
	const to = point(range.endContainer, range.endOffset)
	if (!from || !to) return
	const { x, y, width } = range.getBoundingClientRect()
	return { from, to, x: x + width / 2, y }
}
function Images({ row, side }: { row: Paragraph; side: 'before' | 'after' }) {
	const { t } = useTranslation('source')
	return row.images
		.filter((img) => img.position === side)
		.sort((a, b) => a.order - b.order)
		.map(({ cachePath, order }) =>
			cachePath ? (
				<ZoomImage
					key={order}
					className={s.illustration}
					src={window.novelive.resourceUrl(cachePath)}
					alt={t('原文插图')}
					cap="default"
					zoomable
				/>
			) : (
				<span key={order} className={s.meta}>
					{t('插图暂不可用')}
				</span>
			),
		)
}
export type ReaderHeader = { title: string; tabs: ReactNode; discuss: string }

export function Reader({
	workId,
	citation,
	visit,
	back,
	header,
}: {
	workId: string
	citation?: SourceCitation
	visit?: (workId: string, citation: SourceCitation) => void
	back?: () => void
	header?: ReaderHeader
}) {
	const { t } = useTranslation('source')
	const { open } = useSessions()
	const [series, setSeries] = useState<Series>()
	const [at, setAt] = useState<Position>()
	const [rows, setRows] = useState<Paragraph[]>()
	const [hits, setHits] = useState<Hit[]>([])
	const [selected, setSelected] = useState<Selected>()
	const [error, setError] = useState<string>()
	const [{ query, delay }, setInput] = useState({ query: '', delay: 0 })
	const [search, setSearch] =
		useState<CommandOutput<'bibleAssets.sourcePage'>>()
	const [refs, setRefs] = useState<Reference[]>()
	const [lookup, setLookup] = useState(false)
	const body = useRef<HTMLDivElement>(null)
	const request = useRef(0)
	const fail = useCallback(
		(cause: unknown) => setError(humanizeError(cause).message),
		[],
	)
	useEffect(() => {
		let live = true
		Promise.all([
			call('crew.series', { workId }),
			citation ? resolved(workId, citation) : undefined,
		]).then(
			([book, result]) => {
				if (!live) return
				setSeries(book)
				const chapterId = book.volumes
					.flatMap((v) => v.works)
					.find((w) => w.workId === workId)
					?.chapters.find((c) => c.participatesInAdaptation)?.chapterId
				if (result) {
					setHits(result.highlights)
					const h = result.highlights[0]
					setAt({ workId: h.workId, chapterId: h.chapterId })
				} else if (chapterId) setAt({ workId, chapterId })
			},
			(reason) => {
				if (live) fail(reason)
			},
		)
		return () => {
			live = false
		}
	}, [workId, citation, fail])
	const atWorkId = at?.workId
	const atChapterId = at?.chapterId
	useEffect(() => {
		if (!atWorkId || !atChapterId) return
		let live = true
		setError(undefined)
		setSelected(undefined)
		setRows(undefined)
		async function load(current: Position) {
			let cursor: string | undefined
			const page: Paragraph[] = []
			do {
				const result: CommandOutput<'bibleAssets.sourcePage'> = await call(
					'bibleAssets.sourcePage',
					{ ...current, limit: 50, cursor },
				)
				if (!live) return
				page.push(...result.items)
				cursor = result.nextCursor ?? undefined
			} while (cursor)
			setRows(page)
		}
		void load({ workId: atWorkId, chapterId: atChapterId }).catch((reason) => {
			if (live) fail(reason)
		})
		return () => {
			live = false
		}
	}, [atWorkId, atChapterId, fail])
	useEffect(() => {
		if (!rows) return
		const mark = body.current?.querySelector<HTMLElement>('mark')
		const target = mark ?? body.current
		target?.scrollIntoView({ block: hits.length ? 'center' : 'start' })
		mark?.focus({ preventScroll: true })
	}, [rows, hits])
	useEffect(() => {
		const clear = (event: Event) => {
			if (
				event.target instanceof Node &&
				body.current &&
				!event.target.contains(body.current)
			) {
				return
			}
			setSelected(undefined)
		}
		const check = () =>
			setSelected(
				body.current?.contains(document.getSelection()?.anchorNode ?? null)
					? selection()
					: undefined,
			)
		document.addEventListener('selectionchange', check)
		window.addEventListener('scroll', clear, true)
		return () => {
			document.removeEventListener('selectionchange', check)
			window.removeEventListener('scroll', clear, true)
		}
	}, [])
	function changeQuery(value: string) {
		request.current++
		setSearch(undefined)
		// Search a pasted phrase immediately; coalesce individual keystrokes.
		setInput({ query: value, delay: value.length > query.length + 1 ? 0 : 120 })
	}
	useEffect(() => {
		if (!query.trim()) return
		let live = true
		const timer = setTimeout(
			() =>
				void call('bibleAssets.sourcePage', {
					workId,
					scope: 'series',
					query: query.trim(),
					limit: 50,
				}).then(
					(result) => {
						if (live) setSearch(result)
					},
					(reason) => {
						if (live) fail(reason)
					},
				),
			delay,
		)
		return () => {
			live = false
			clearTimeout(timer)
		}
	}, [workId, query, delay, fail])
	const rawVolumes = series ? directory(series) : []
	const volumes = rawVolumes.map((vol) => ({
		...vol,
		meta:
			rawVolumes.length > 1
				? t('{{count}} 章', { count: vol.chapters.length })
				: undefined,
	}))
	const chapters = volumes.flatMap((vol) => vol.chapters)
	const current = chapters.find((ch) => at && ch.chapterId === chapterKey(at))
	const activeVolume = volumes.find(
		(v) => current && v.chapters.includes(current),
	)
	const hitChapters = hits.filter(
		(h, i) =>
			hits.findIndex((other) => chapterKey(other) === chapterKey(h)) === i,
	)
	const names = {
		evidence: t('设定依据'),
		term: t('术语'),
		translation: t('译名'),
	}
	async function jump(id: string, ref: SourceCitation, quote = false) {
		const ticket = ++request.current
		const { highlights, label } = await resolved(id, ref)
		if (ticket !== request.current) return
		const first = highlights[0]
		if (quote) {
			open({
				workId: first.workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: first.chapterId,
				page: {
					workId: first.workId,
					view: 'source',
					chapterId: first.chapterId,
				},
				focus: {
					kind: 'paragraph',
					id: first.paragraphId,
					label,
					chapterId: first.chapterId,
				},
				citations: [
					{
						citation: ref,
						label,
						excerpt: highlights.map((h) => h.excerpt).join('\n'),
					},
				],
			})
		} else {
			setHits(highlights)
			setAt({ workId: first.workId, chapterId: first.chapterId })
			changeQuery('')
			setLookup(false)
		}
		setSelected(undefined)
	}
	async function resolveSelection(quote: boolean) {
		if (!selected || !at) return
		const ref = await call('source.captureCitation', {
			workId: at.workId,
			from: selected.from,
			to: selected.to,
		})
		await jump(at.workId, ref, quote)
	}
	async function evidence() {
		setLookup(!lookup)
		if (lookup || !at) return
		setRefs(undefined)
		const page = await call('bibleAssets.list', {
			workId: at.workId,
			limit: 200,
		})
		const list: Reference[] = []
		function add(page: CommandOutput<'bibleAssets.list'>) {
			const { bible } = page
			for (const ref of page.citations ?? []) {
				const entry = bible.glossary.find((item) => item.id === ref.target.id)
				const name = [...bible.character, ...bible.location].find(
					(item) => item.id === ref.target.id,
				)?.name
				const excerpt =
					ref.kind === 'evidence'
						? name
						: ref.kind === 'term'
							? entry?.original
							: entry?.written
				list.push({ ...ref, excerpt })
			}
		}
		add(page)
		while (page.nextCursor) {
			const more = await call('bibleAssets.list', {
				workId: at.workId,
				limit: 200,
				cursor: page.nextCursor,
			})
			add(more)
			page.nextCursor = more.nextCursor
		}
		setRefs(list)
	}
	return (
		<WorkbenchPage
			title={header?.title ?? t('原文')}
			tabs={header?.tabs}
			context={header ? undefined : series?.title}
			onBack={back}
			testId="reader"
			actions={
				<div className={s.actions}>
					{series && series.totals.chapters > 20 && (
						<ExpandableSearch
							size="header"
							ariaLabel={t('搜索全系列原文')}
							value={query}
							onChange={changeQuery}
							placeholder={t('搜索全系列原文')}
						/>
					)}
					<Button
						size="sm"
						variant="ghost"
						icon={BookOpenText}
						disabled={!at}
						onClick={() => {
							changeQuery('')
							void evidence().catch(fail)
						}}
					>
						{t('出处索引')}
					</Button>
					{header && (
						<Button
							size="sm"
							variant="primary"
							icon={MessageCircle}
							disabled={!current}
							onClick={() => {
								if (!current) return
								const { workId, original: chapterId, title } = current
								const focus = {
									kind: 'chapter' as const,
									id: chapterId,
									label: title,
									chapterId,
								}
								open({
									workId,
									role: 'producer',
									focus,
									page: { workId, view: 'source', chapterId, focus },
								})
							}}
						>
							{header.discuss}
						</Button>
					)}
				</div>
			}
		>
			<div className={s.layout}>
				<Pane
					width={280}
					className={s.contents}
					scroll={false}
					padding="compact"
				>
					<ChapterNav
						height="fill"
						volumes={volumes}
						activeChapterId={at && chapterKey(at)}
						collapsibleVolumes={volumes.length > 1}
						emptyText={series ? undefined : ''}
						onSelectChapter={(id) => {
							const c = chapters.find((row) => row.chapterId === id)
							if (c) {
								changeQuery('')
								setLookup(false)
								setHits((prev) => (prev.length ? [] : prev))
								setAt((prev) =>
									prev?.workId === c.workId && prev.chapterId === c.original
										? prev
										: { workId: c.workId, chapterId: c.original },
								)
							}
						}}
					/>
				</Pane>
				<Pane viewportTestId="reader-viewport">
					<ReadingColumn width={720}>
						{error && <ErrorNotice error={{ message: error }} />}
						{query.trim() ? (
							<div className={s.list}>
								<div className={s.actions}>
									<h2>{t('搜索结果')}</h2>
									<IconButton
										icon={X}
										label={t('结束搜索')}
										onClick={() => changeQuery('')}
									/>
								</div>
								{!search ? (
									<Skeleton />
								) : !search.items.length ? (
									<p>{t('没有找到相关段落。')}</p>
								) : (
									search.items.map((row) => (
										<Citation
											key={chapterKey(row) + row.paragraphId}
											label={[
												volumes.find((v) => v.volumeId === row.volumeId)?.title,
												row.chapterTitle,
												t('第 {{n}} 段', { n: row.paragraphSeq }),
											].join(' · ')}
											excerpt={row.snippet}
											onClick={() =>
												visit
													? visit(row.workId, row.citation)
													: void jump(row.workId, row.citation).catch(fail)
											}
										/>
									))
								)}
								{search?.nextCursor && (
									<Button
										onClick={() =>
											void call('bibleAssets.sourcePage', {
												workId,
												scope: 'series',
												query: query.trim(),
												cursor: search.nextCursor ?? undefined,
												limit: 50,
											}).then(
												(page) =>
													setSearch((prev) =>
														prev === search
															? {
																	...page,
																	items: search.items.concat(page.items),
																}
															: prev,
													),
												fail,
											)
										}
									>
										{t('更多结果')}
									</Button>
								)}
							</div>
						) : lookup ? (
							<div className={s.list}>
								<div className={s.actions}>
									<h2>{t('出处索引')}</h2>
									<IconButton
										icon={X}
										label={t('返回原文')}
										onClick={() => setLookup(false)}
									/>
								</div>
								{!refs ? (
									<Skeleton />
								) : !refs.length ? (
									<p>{t('本卷暂无出处。可在原文中选中文字查找。')}</p>
								) : (
									refs.map(({ kind, citation: ref, target, excerpt }) => {
										const anchor = ref.anchors[0]
										const ch = anchor
											? chapters.find(
													(row) => row.original === anchor.originalChapterId,
												)
											: undefined
										return (
											<div
												key={target.id + kind + JSON.stringify(ref)}
												className={s.refRow}
											>
												<Citation
													label={names[kind]}
													excerpt={excerpt}
													onClick={() =>
														visit
															? visit(at?.workId ?? workId, ref)
															: void jump(at?.workId ?? workId, ref).catch(fail)
													}
												/>
												{ch && <span className={s.meta}>{ch.title}</span>}
											</div>
										)
									})
								)}
							</div>
						) : (
							<div className={s.paper} ref={body}>
								<div className={s.meta}>{activeVolume?.title}</div>
								<h1>{current?.title}</h1>
								{hitChapters.length > 1 && (
									<div className={s.actions}>
										{hitChapters.map((h) => (
											<Citation
												key={chapterKey(h)}
												label={
													h.chapterTitle +
													' · ' +
													t('第 {{n}} 段', { n: h.paragraphSeq })
												}
												onClick={() =>
													setAt({ workId: h.workId, chapterId: h.chapterId })
												}
											/>
										))}
									</div>
								)}
								{!rows && !error ? (
									<Skeleton />
								) : (
									rows?.map((row) => {
										const hit = hits.find(
											(h) =>
												chapterKey(row) === chapterKey(h) &&
												h.paragraphId === row.paragraphId,
										)
										return (
											<div key={row.paragraphId} className={s.paragraph}>
												<Images row={row} side="before" />
												<p>
													<span aria-hidden="true" className={s.number}>
														{row.paragraphSeq}
													</span>
													<span
														data-chapter={row.chapterId}
														data-paragraph={row.paragraphId}
													>
														{hit ? (
															<>
																{row.text.slice(0, hit.startOffset)}
																<mark tabIndex={-1}>
																	{row.text.slice(
																		hit.startOffset,
																		hit.endOffset,
																	)}
																</mark>
																{row.text.slice(hit.endOffset)}
															</>
														) : (
															row.text
														)}
													</span>
												</p>
												<Images row={row} side="after" />
											</div>
										)
									})
								)}
								{rows && !rows.length && <p>{t('本章暂无原文。')}</p>}
							</div>
						)}
					</ReadingColumn>
				</Pane>
			</div>
			<SelectionToolbar
				open={!!selected}
				x={selected?.x}
				y={selected?.y}
				testId="source-selection"
			>
				<Button
					size="sm"
					variant="ghost"
					icon={MessageSquareQuote}
					onClick={() => void resolveSelection(true).catch(fail)}
				>
					{t('引用给制作组')}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					icon={Search}
					onClick={() => void resolveSelection(false).catch(fail)}
				>
					{t('查出处')}
				</Button>
			</SelectionToolbar>
		</WorkbenchPage>
	)
}
