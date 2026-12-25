import { commandError, type DraftContent } from '@novelive/creator/contract'
import {
	Check,
	Columns2,
	FileText,
	ListChecks,
	MessageCircle,
	PlayCircle,
	Plus,
	Sparkles,
	Undo2,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Navigate, useLocation, useNavigate } from 'react-router-dom'
import { humanizeError } from '../../format/errors'
import {
	Button,
	ChapterNav,
	EmptyState,
	ErrorNotice,
	IconButton,
	Pane,
	ReadingColumn,
	ScrollArea,
	Skeleton,
	SortableDragHandle,
	SortableList,
	StatusWord,
	useToast,
	WorkbenchPage,
} from '../../kit'
import type { LibrarySelection } from '../library'
import { useSessions } from '../sessions'
import {
	call,
	chapterKey,
	directory,
	type Position,
	resolved,
	type Series,
} from '../source'
import { Apply, type Decision, type Review } from './Apply'
import {
	applied,
	clear,
	type Document,
	different,
	enqueue,
	keyFor,
	prepare,
	read,
	write,
} from './Drafts'
import {
	compile,
	content,
	type Editor,
	joinLines,
	type Line,
	lineText,
	type Pending,
	pending,
	plain,
	type Scene,
	type SceneGroup,
	sceneCandidates,
	withSource,
} from './document'
import { PendingView } from './PendingImages'
import { Preview } from './Preview'
import { Rewrite } from './Rewrite'
import { Rows } from './Rows'
import { SceneSource } from './SceneSource'
import s from './Script.module.css'

export function Script({
	selectedWork,
	back,
}: {
	selectedWork?: LibrarySelection
	back: () => void
}) {
	const go = useNavigate()
	const fromPlayer = useLocation().state?.fromPlayer
	if (!selectedWork || selectedWork.imported) return <Navigate to="/" replace />
	return (
		<Book
			key={selectedWork.workId}
			workId={selectedWork.workId}
			back={fromPlayer ? () => go(-1) : back}
		/>
	)
}

function Book({ workId, back }: { workId: string; back: () => void }) {
	const { t } = useTranslation('script')
	const target = useLocation().state?.position?.chapterId
	const [series, setSeries] = useState<Series>()
	const [at, choose] = useState<Position>()
	const [error, setError] = useState<string>()
	useEffect(() => {
		let live = true
		call('crew.series', { workId }).then(
			(book) => {
				if (!live) return
				setSeries(book)
				// 不改编的章节没有剧本，不在这里出现。
				const chapters =
					book.volumes
						.flatMap((v) => v.works)
						.find((w) => w.workId === workId)
						?.chapters.filter((c) => c.participatesInAdaptation) ?? []
				const first =
					chapters.find((c) => c.chapterId === target) ??
					chapters.find((c) => c.published) ??
					chapters[0]
				if (first) choose({ workId, chapterId: first.chapterId })
			},
			(reason) => {
				if (live) setError(humanizeError(reason).message)
			},
		)
		return () => {
			live = false
		}
	}, [workId, target])
	return series && at ? (
		<Chapter
			key={chapterKey(at)}
			at={at}
			choose={choose}
			series={series}
			back={back}
		/>
	) : (
		<WorkbenchPage title={t('剧本')}>
			<Pane>
				{error ? (
					<ErrorNotice error={{ message: error }} />
				) : series ? (
					<EmptyState
						placement="page"
						icon={FileText}
						text={t('还没有章节，请先整理目录。')}
					/>
				) : (
					<Skeleton />
				)}
			</Pane>
		</WorkbenchPage>
	)
}

type Place = {
	at: Position
	choose: (next: Position) => void
	series: Series
	back: () => void
}

function Chapter(props: Place) {
	const { t } = useTranslation('script')
	const { at, series, back, choose } = props
	const [doc, setDoc] = useState<Document>()
	const [version, refresh] = useState(0)
	const [error, setError] = useState<string>()
	const toast = useToast()
	const reload = () => {
		setError(undefined)
		setDoc(undefined)
		refresh((n) => n + 1)
	}
	useEffect(() => {
		let live = true
		let editorId: string | undefined
		const close = (id: string) =>
			void call('editor.close', { ...at, editorId: id }).catch((reason) =>
				toast(humanizeError(reason).message),
			)
		const timer = setTimeout(
			() => {
				void read(at).then(
					(result) => {
						editorId = result.editor.editorId
						if (live) setDoc(result)
						else close(editorId)
					},
					(reason) => {
						if (live) setError(humanizeError(reason).message)
					},
				)
			},
			version ? 1 : 0,
		)
		return () => {
			clearTimeout(timer)
			live = false
			if (editorId) close(editorId)
		}
	}, [at, toast, version])
	if (doc) return <Page {...props} doc={doc} reload={reload} />
	return (
		<WorkbenchPage title={t('剧本')}>
			<Nav series={series} at={at} choose={choose} />
			<Pane>
				{error ? (
					<div className={s.stack}>
						<ErrorNotice error={{ message: error }} />
						<div className={s.tools}>
							<Button onClick={reload}>{t('重试')}</Button>
							<Button onClick={back}>{t('返回制作台')}</Button>
						</div>
					</div>
				) : (
					<Skeleton />
				)}
			</Pane>
		</WorkbenchPage>
	)
}

function Nav({
	at,
	choose,
	series,
	scenes,
	active,
	jump,
	reorder,
	add,
	collapseBelow,
}: {
	at: Position
	choose: Place['choose']
	series: Series
	scenes?: Scene[]
	active?: Scene
	jump?: (s: Scene) => void
	reorder?: (scenes: Scene[]) => void
	add?: () => void
	collapseBelow?: 1440 | 1600
}) {
	const { t } = useTranslation('script')
	const volumes = directory(series)
		.map((v) => ({
			...v,
			chapters: v.chapters
				.filter((ch) => ch.participatesInAdaptation)
				.map((ch) => ({
					...ch,
					status: ch.published ? t('已发布') : t('等待'),
					statusTone: ch.published
						? ('success' as const)
						: ('neutral' as const),
				})),
		}))
		.filter((v) => v.chapters.length > 0)
	return (
		<Pane
			width={280}
			className={s.directory}
			padding="compact"
			scroll={false}
			collapseBelow={collapseBelow}
		>
			<ChapterNav
				height="fill"
				volumes={volumes}
				activeChapterId={chapterKey(at)}
				onSelectChapter={(id) => {
					const c = volumes
						.flatMap((v) => v.chapters)
						.find((ch) => ch.chapterId === id)
					if (c && id !== chapterKey(at))
						choose({ workId: c.workId, chapterId: c.original })
				}}
				renderDetail={() =>
					!!scenes?.length && (
						<div className={s.nav}>
							<SortableList
								items={scenes}
								getId={(item) => item.sceneId}
								onReorder={(next) => reorder?.(next)}
								renderItem={(scene, { index, handleProps }) => (
									<div className={s.tools} data-current={scene === active}>
										<SortableDragHandle
											{...handleProps}
											label={t('拖动场次')}
										/>
										<Button
											size="sm"
											variant="ghost"
											className={s.navScene}
											onClick={() => jump?.(scene)}
										>
											{t('第 {{n}} 场', { n: index + 1 })} · {scene.title}
										</Button>
									</div>
								)}
							/>
							{active && (
								<Button
									size="sm"
									icon={Plus}
									variant="ghost"
									className={s.navAdd}
									onClick={add}
								>
									{t('新增场次')}
								</Button>
							)}
						</div>
					)
				}
			/>
		</Pane>
	)
}

type Conflict = { revision: number; current: Scene[] }

function ConflictView({
	editor,
	base,
	current,
	draft,
	busy,
	error,
	onBack,
	onUseCurrent,
	onRebaseDraft,
}: {
	editor: Editor
	base: Scene[]
	current: Scene[]
	draft: Scene[]
	busy: boolean
	error?: string
	onBack: () => void
	onUseCurrent: () => void
	onRebaseDraft: () => void
}) {
	const { t } = useTranslation('script')
	const sceneIds = Array.from(
		new Set([
			...base.map((sc) => sc.sceneId),
			...current.map((sc) => sc.sceneId),
			...draft.map((sc) => sc.sceneId),
		]),
	)
	function renderLineRow(line?: Line) {
		if (!line) return <span className={s.muted}>{t('无')}</span>
		const speaker =
			line.alias ||
			editor.speakerNames[line.speaker] ||
			(line.kind === 'wait'
				? t('停顿')
				: line.kind === 'caption'
					? t('字幕')
					: t('旁白'))
		return (
			<div className={s.diffLine}>
				<strong>{speaker}</strong> {plain(line.body)}
			</div>
		)
	}

	return (
		<WorkbenchPage
			title={t('正式稿已变化')}
			context={editor.chapter.title}
			onBack={busy ? undefined : onBack}
			testId="script-conflict"
			actions={
				<div className={s.actions}>
					<Button size="sm" disabled={busy} onClick={onUseCurrent}>
						{t('改用现稿')}
					</Button>
					<Button
						size="sm"
						variant="primary"
						loading={busy}
						onClick={onRebaseDraft}
					>
						{t('以现稿为基准保留草稿')}
					</Button>
				</div>
			}
		>
			<Pane>
				<ReadingColumn width={820}>
					{error && <ErrorNotice error={{ message: error }} />}
					<h2 className={s.title}>{t('逐行对照')}</h2>
					{sceneIds.map((sid, idx) => {
						const bScene = base.find((sc) => sc.sceneId === sid)
						const cScene = current.find((sc) => sc.sceneId === sid)
						const dScene = draft.find((sc) => sc.sceneId === sid)
						const title =
							cScene?.title ?? dScene?.title ?? bScene?.title ?? t('场次')
						const lineIds = Array.from(
							new Set([
								...(bScene?.lines.map((l) => l.id) ?? []),
								...(cScene?.lines.map((l) => l.id) ?? []),
								...(dScene?.lines.map((l) => l.id) ?? []),
							]),
						)
						const changedIds = lineIds.filter((lid) => {
							const bLine = bScene?.lines.find((l) => l.id === lid)
							const cLine = cScene?.lines.find((l) => l.id === lid)
							const dLine = dScene?.lines.find((l) => l.id === lid)
							const bText = bLine ? lineText(bLine) : ''
							const cText = cLine ? lineText(cLine) : ''
							const dText = dLine ? lineText(dLine) : ''
							return bText !== cText || bText !== dText || cText !== dText
						})
						if (!changedIds.length) return null
						return (
							<section key={sid} className={s.block}>
								<div className={s.diffSceneHead}>
									<h3>
										{t('第 {{n}} 场', { n: idx + 1 })} · {title}
									</h3>
								</div>
								<div className={s.diffList}>
									{changedIds.map((lid) => {
										const bLine = bScene?.lines.find((l) => l.id === lid)
										const cLine = cScene?.lines.find((l) => l.id === lid)
										const dLine = dScene?.lines.find((l) => l.id === lid)
										return (
											<div key={lid} className={s.diffPair}>
												<div className={s.diff} data-kind="base">
													<span>{t('本次基准')}</span>
													<div className={s.diffLines}>
														{renderLineRow(bLine)}
													</div>
												</div>
												<div className={s.diff} data-kind="before">
													<span>{t('现稿')}</span>
													<div className={s.diffLines}>
														{renderLineRow(cLine)}
													</div>
												</div>
												<div className={s.diff} data-kind="after">
													<span>{t('草稿')}</span>
													<div className={s.diffLines}>
														{renderLineRow(dLine)}
													</div>
												</div>
											</div>
										)
									})}
								</div>
							</section>
						)
					})}
				</ReadingColumn>
			</Pane>
		</WorkbenchPage>
	)
}

function Page({
	at,
	choose,
	series,
	back,
	doc,
	reload,
}: Place & { doc: Document; reload: () => void }) {
	const { t } = useTranslation('script')
	const { editor, key, initial, base } = doc
	const { workId, chapterId } = at
	const { open, active: session } = useSessions()
	const go = useNavigate()
	const toast = useToast()
	const [scenes, setScenes] = useState(initial)
	const [stack, setStack] = useState<Scene[][]>([])
	const [error, setError] = useState<string>()
	const [state, status] = useState<'saving' | 'saved' | 'failed'>('saved')
	const [syncPending, setSyncPending] = useState(doc.syncPending)
	const [uncertainSave, setUncertainSave] = useState<number>()
	const { state: locationState } = useLocation()
	const target = locationState?.position
	const arrival = target?.chapterId === chapterId ? target : undefined
	const [sceneId, current] = useState<string>(
		arrival?.sceneId ?? initial[0]?.sceneId,
	)
	const [lineId, focus] = useState<string | undefined>(arrival?.sentenceId)
	const [busy, wait] = useState(false)
	const [split, toggle] = useState(false)
	const [preview, play] = useState(Boolean(locationState?.preview))
	const [review, showReview] = useState<Review>()
	const [conflict, compare] = useState<Conflict>()
	const [rewrite, showRewrite] = useState<Scene>()
	const [initialPick, setInitialPick] = useState<string>()
	const [items, setItems] = useState<Pending[]>([])
	const [list, showList] = useState(false)
	const [groups, setGroups] = useState<SceneGroup[]>([])
	const ticket = useRef(0)
	const refs = useRef(new Map<string, HTMLElement>())
	const arriving = useRef(preview)
	useEffect(() => {
		// 预览会自己滚到正放的那一句。
		if (arrival?.sceneId && !arriving.current)
			refs.current.get(arrival.sceneId)?.scrollIntoView({ block: 'start' })
		arriving.current = false
	}, [arrival?.sceneId])
	const active = scenes.find((scene) => scene.sceneId === sceneId) ?? scenes[0]
	const dirty = different(content(base, scenes))
	const fail = useCallback(
		(cause: unknown) => setError(humanizeError(cause).message),
		[],
	)
	useEffect(() => {
		let live = true
		void pending(at).then((rows) => {
			if (live) setItems(rows)
		}, fail)
		return () => {
			live = false
		}
	}, [at, fail])
	function save(next: Scene[]) {
		setScenes(next)
		setError(undefined)
		status('saving')
		const n = ++ticket.current
		enqueue(
			at,
			async () => {
				await write(at, key, base, content(base, next))
				if (n === ticket.current) status('saved')
			},
			(reason) => {
				if (n === ticket.current) {
					status('failed')
					fail(reason)
					toast(humanizeError(reason).message)
				}
			},
		)
	}
	function retrySync() {
		run(async () => {
			const revision = ticket.current
			if (state === 'failed') save(scenes)
			const result = await call('editor.retrySync', at)
			setSyncPending(false)
			toast(
				result.playable
					? t('修改已应用，播放器已更新。')
					: t('修改已应用，等待可玩内容就绪。'),
			)
			if (state === 'saved' && revision === ticket.current) reload()
		})
	}
	useEffect(() =>
		window.novelive.on('creator.ready', () => {
			if (syncPending) retrySync()
			else if (uncertainSave !== undefined)
				run(async () => {
					await call('editor.retrySync', at)
					setUncertainSave(undefined)
					if (state === 'failed') save(scenes)
					else if (state === 'saved' && ticket.current === uncertainSave)
						reload()
				})
			else if (state === 'failed') save(scenes)
		}),
	)
	function update(next: Scene[]) {
		setStack((old) => [...old, scenes])
		save(next)
	}
	function undo() {
		const prev = stack.at(-1)
		if (prev) {
			setStack(stack.slice(0, -1))
			save(prev)
		}
	}
	useEffect(() => {
		function keydown(event: KeyboardEvent) {
			if (
				session ||
				refs.current.get(active?.sceneId)?.closest('[hidden]') ||
				document.querySelector('[aria-modal="true"]')
			)
				return
			if (
				event.key === 'Escape' &&
				(conflict || list || rewrite || review || preview || split)
			) {
				event.preventDefault()
				event.stopImmediatePropagation()
				if (conflict) compare(undefined)
				else if (list) showList(false)
				else if (rewrite) showRewrite(undefined)
				else if (review) showReview(undefined)
				else if (preview) play(false)
				else toggle(false)
			}
			if (
				!busy &&
				!conflict &&
				!list &&
				!review &&
				(event.ctrlKey || event.metaKey) &&
				event.key.toLowerCase() === 'z'
			) {
				event.preventDefault()
				undo()
			}
		}
		window.addEventListener('keydown', keydown, true)
		return () => window.removeEventListener('keydown', keydown, true)
	})
	function run(task: () => Promise<void>) {
		if (busy) return
		wait(true)
		setError(undefined)
		void task()
			.catch(fail)
			.finally(() => wait(false))
	}
	function jump(scene: Scene) {
		current(scene.sceneId)
		focus(undefined)
		refs.current.get(scene.sceneId)?.scrollIntoView({ block: 'start' })
	}
	function discuss(
		scene: Scene,
		quotes?: DraftContent['citations'],
		ask = false,
	) {
		open({
			workId,
			role: ask ? 'producer' : 'writer',
			anchorKind: ask ? 'work' : 'chapter',
			anchorId: ask ? workId : chapterId,
			page: { workId, view: 'script', chapterId },
			focus: {
				kind: 'scene',
				id: scene.sceneId,
				sceneId: scene.sceneId,
				chapterId,
				label: scene.title,
			},
			citations: quotes,
		})
	}
	async function quote(id: string) {
		const citation = editor.chapter.paragraphs.find(
			(p) => p.id === id,
		)?.citation
		if (!citation) {
			setError(t('原文定位不可用，请重新打开本章。'))
			return
		}
		const result = await resolved(workId, citation)
		discuss(active, [
			{
				label: result.label,
				excerpt: result.highlights.map((h) => h.excerpt).join('\n'),
				citation,
			},
		])
	}
	function ask(
		scene: Scene,
		lines: Line[],
		quote: boolean,
		range?: { from: number; to: number },
	) {
		const citations = lines.flatMap((line) => {
			const clean = plain(line.body)
			const startOffset = range?.from ?? 0,
				endOffset = range?.to ?? clean.length
			const excerpt = clean.slice(startOffset, endOffset)
			return excerpt
				? [
						{
							label: scene.title,
							excerpt,
							startOffset,
							endOffset,
							target: {
								kind: 'sentence',
								chapterId,
								sceneId: scene.sceneId,
								id: line.id,
								revision: key.baseRevision,
							},
						},
					]
				: []
		})
		if (quote && session?.workId === workId) open({ ...session, citations })
		else discuss(scene, citations, !quote)
	}
	async function check() {
		const invalid = scenes.find(
			(scene) =>
				!scene.lines.length ||
				scene.lines.some((l) => l.kind !== 'wait' && !plain(l.body).trim()),
		)
		if (invalid) {
			jump(invalid)
			setError(t('请先补全空白台词，或删除空行。'))
			return
		}
		try {
			compile(editor, scenes)
		} catch (reason) {
			setError(
				t('剧本无法编译，请核对原段、文字标记和演出。') +
					' ' +
					humanizeError(reason).message,
			)
			return
		}
		const result = await prepare(at, doc, scenes)
		if (result.conflict) compare(result.conflict)
		else if (result.review) showReview(result.review)
		else toast(t('没有变化'))
	}
	async function confirm(choice?: Decision) {
		if (!review) return
		const receipt = await call('editor.applyDraft', {
			workId,
			draftId: review.draftId,
			impactRef: review.impact.impactRef,
			choice,
		}).catch(async (error: unknown) => {
			if (!commandError.check(error)) throw error
			if (error.code === 'creator_down' || error.code === 'creator_slow') {
				setUncertainSave(ticket.current)
				showReview(undefined)
				throw error
			}
			if (error.code !== 'stale_revision') throw error
			showReview(undefined)
			await check()
			return undefined
		})
		if (!receipt) return
		if (receipt.syncPending) {
			applied(at)
			showReview(undefined)
			toast(t('剧本已保存，同步到播放器未完成。'))
			reload()
			return
		}
		if (!receipt.writes.length) {
			setError(t('没有变化'))
			return
		}
		applied(at)
		toast(
			receipt.publicationId
				? t('修改已应用，播放器已更新。')
				: t('修改已应用，等待可玩内容就绪。'),
		)
		reload()
	}
	async function adopt(pick: NonNullable<DraftContent['rewrite']>) {
		const { draft } = await call('crew.draft.put', {
			...key,
			partId: pick.itemId,
			content: { rewrite: pick },
		})
		const impact = await call('editor.previewImpact', {
			workId,
			draftId: draft.draftId,
		})
		showRewrite(undefined)
		showReview({ impact, draftId: draft.draftId })
	}
	function start(scene: Scene, pendingId?: string) {
		setInitialPick(pendingId)
		if (dirty) {
			setError(t('请先应用当前修改，再按正式稿改写。'))
			return
		}
		current(scene.sceneId)
		showList(false)
		toggle(false)
		showRewrite(scene)
	}

	if (conflict)
		return (
			<ConflictView
				editor={editor}
				base={base}
				current={conflict.current}
				draft={scenes}
				busy={busy}
				error={error}
				onBack={() => {
					compare(undefined)
					setError(undefined)
				}}
				onUseCurrent={() =>
					run(async () => {
						await clear(at, key)
						reload()
					})
				}
				onRebaseDraft={() =>
					run(async () => {
						const target = keyFor(at, conflict.revision)
						await write(
							at,
							target,
							conflict.current,
							content(conflict.current, scenes),
						)
						if (target.baseRevision !== key.baseRevision)
							await call('crew.draft.discard', key)
						reload()
					})
				}
			/>
		)

	if (list)
		return (
			<PendingView
				at={at}
				editor={editor}
				scenes={scenes}
				groups={groups}
				items={items}
				busy={busy}
				error={error}
				onBack={() => {
					showList(false)
					setError(undefined)
				}}
				onRewrite={start}
				onResolveMark={(suggestionId, decision) =>
					run(async () => {
						await call('editor.resolveMark', {
							...at,
							editorId: editor.editorId,
							expectedRevision: editor.chapter.revision,
							suggestionId,
							decision,
						})
						showList(false)
						reload()
					})
				}
				onProposeMark={(mark) =>
					run(async () => {
						await call('editor.proposeMarks', {
							...at,
							marks: [mark],
						})
						showList(false)
						reload()
					})
				}
				onDone={() => {
					showList(false)
					reload()
				}}
			/>
		)

	if (review)
		return (
			<Apply
				editor={editor}
				scenes={scenes}
				review={review}
				applying={busy}
				error={error}
				confirm={(choice) => run(() => confirm(choice))}
				back={() => {
					showReview(undefined)
					setError(undefined)
				}}
			/>
		)

	const published = series.volumes
		.flatMap((v) => v.works)
		.find((w) => w.workId === workId)
		?.chapters.find((c) => c.chapterId === chapterId)?.published
	// 试玩带着没应用的草稿；退出后回到这一句的预览。
	function playtest() {
		if (!active) return
		try {
			compile(editor, scenes)
		} catch (reason) {
			setError(humanizeError(reason).message)
			return
		}
		const position = lineId && {
			chapterId,
			sceneId: active.sceneId,
			sentenceId: lineId,
		}
		go('/script', { replace: true, state: { position, preview: true } })
		go('/player', {
			state: {
				player: { workId, chapterId, position, playtest: true, from: 'script' },
			},
		})
	}
	const aside = {
		editor,
		scenes,
		scene: active,
		split,
		toggle: () => {
			if (!split) showRewrite(undefined)
			toggle(!split)
		},
		selectScene: (nextId: string) => current(nextId),
		update,
		rewrite: start,
		quote: (id: string) => run(() => quote(id)),
	}

	return (
		<WorkbenchPage
			title={t('剧本')}
			context={editor.chapter.title}
			onBack={locationState?.fromPlayer ? back : undefined}
			testId="script"
			className={session && !split && !rewrite ? s.discussing : undefined}
			actions={
				<div className={s.actions}>
					<Button
						size="sm"
						variant={preview ? 'secondary' : 'ghost'}
						icon={PlayCircle}
						disabled={!active}
						aria-pressed={preview}
						onClick={() => play(!preview)}
					>
						{t('预览编辑')}
					</Button>
					<Button
						size="sm"
						variant={split ? 'secondary' : 'ghost'}
						icon={Columns2}
						disabled={!active}
						onClick={() => {
							if (!split) showRewrite(undefined)
							toggle(!split)
						}}
					>
						{t('原文对照')}
					</Button>
					<Button
						size="sm"
						variant="ghost"
						icon={ListChecks}
						onClick={() =>
							run(async () => {
								setItems(await pending(at))
								setGroups(await sceneCandidates(at))
								showList(true)
							})
						}
					>
						{t('待选结果')}
						{items.length + editor.chapter.markSuggestions.length
							? ` · ${items.length + editor.chapter.markSuggestions.length}`
							: ''}
					</Button>
					<StatusWord tone={state === 'failed' ? 'danger' : 'neutral'}>
						{state === 'failed'
							? t('暂存失败')
							: state === 'saving'
								? t('暂存中')
								: t('已暂存')}
					</StatusWord>
					<IconButton
						icon={Undo2}
						size="sm"
						disabled={!stack.length || busy}
						label={t('撤销')}
						onClick={undo}
					/>
					<Button
						size="sm"
						icon={Check}
						variant={rewrite ? 'secondary' : 'primary'}
						disabled={!dirty || state === 'saving'}
						loading={busy}
						onClick={() => run(check)}
					>
						{t('应用修改')}
					</Button>
				</div>
			}
		>
			<Nav
				at={at}
				choose={choose}
				series={series}
				active={active}
				scenes={scenes}
				jump={jump}
				collapseBelow={split || rewrite ? 1600 : undefined}
				reorder={(next) =>
					update(
						next.map((item, index) =>
							withSource(item, scenes[index].sourceIds),
						),
					)
				}
				add={() => {
					showRewrite(undefined)
					toggle(true)
					if (active.sourceIds.length < 2)
						setError(t('本场只有一段，请先调整相邻场次的分界。'))
				}}
			/>
			<Pane scroll={false} padding="none">
				<div className={s.workspace}>
					{preview && active && (
						<Preview
							editor={editor}
							scenes={scenes}
							sceneId={active.sceneId}
							lineId={lineId}
							onMove={(nextScene, nextLine) => {
								current(nextScene)
								focus(nextLine)
							}}
							playtest={published ? playtest : undefined}
							close={() => play(false)}
						/>
					)}
					<ScrollArea
						className={s.workspaceBody}
						viewportClassName={s.editor}
						viewportTestId="script-viewport"
					>
						{!active && (
							<EmptyState
								placement="page"
								icon={FileText}
								text={t('本章还没有剧本。请先在制作台完成编剧。')}
								actions={<Button onClick={back}>{t('返回制作台')}</Button>}
							/>
						)}
						<ReadingColumn width={820}>
							{syncPending && (
								<Button onClick={retrySync} disabled={busy}>
									{t('重试播放器同步')}
								</Button>
							)}
							{error && (
								<div className={s.notice}>
									<ErrorNotice error={{ message: error }} />
								</div>
							)}
							<div
								className={s.chapter}
								data-inline-scenes={split || !!rewrite}
								inert={busy}
							>
								{scenes.map((scene, index) => (
									<section
										key={scene.sceneId}
										className={s.block}
										ref={(el) => {
											if (el) refs.current.set(scene.sceneId, el)
											else refs.current.delete(scene.sceneId)
										}}
										data-testid="scene"
									>
										<header className={s.sceneHeader}>
											<h2 className={s.title}>
												{t('第 {{n}} 场', { n: index + 1 })} · {scene.title}
											</h2>
											<Button
												icon={Sparkles}
												variant="ghost"
												onClick={() => start(scene)}
											>
												{t('改写本场')}
											</Button>
											<Button
												icon={MessageCircle}
												variant="ghost"
												onClick={() => discuss(scene)}
											>
												{t('讨论这一场')}
											</Button>
										</header>
										<SceneSource {...aside} scene={scene} compact />
										<Rows
											editor={editor}
											scene={scene}
											scenes={scenes}
											playing={preview && active === scene ? lineId : undefined}
											focus={(line) => {
												current(scene.sceneId)
												focus(line?.id)
											}}
											change={(lines) => {
												current(scene.sceneId)
												update(
													scenes.map((item) =>
														item === scene ? { ...item, lines } : item,
													),
												)
											}}
											moveTo={(picked, target) =>
												update(
													scenes.map((item) =>
														item === scene
															? {
																	...item,
																	lines: item.lines.filter(
																		(l) => !picked.includes(l),
																	),
																}
															: item === target
																? {
																		...item,
																		lines: joinLines(item.lines, picked),
																	}
																: item,
													),
												)
											}
											talk={(rows, quote, range) =>
												ask(scene, rows, quote, range)
											}
										/>
									</section>
								))}
							</div>
						</ReadingColumn>
					</ScrollArea>
				</div>
			</Pane>
			{rewrite ? (
				<Rewrite
					editor={editor}
					scene={rewrite}
					initialPick={initialPick}
					items={items}
					replace={setItems}
					close={() => showRewrite(undefined)}
					adopt={adopt}
				/>
			) : (
				active && <SceneSource {...aside} />
			)}
		</WorkbenchPage>
	)
}
